import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
let DealsTable: any;
let DealDrawer: any;
let formatMod: any;
let StandardReportsPanel: any;
let handler: (method: string, path: string, body: any) => any;

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const flush = async (ms = 25) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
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
  await act(async () => { root.render(React.createElement(Component, props)); });
  await flush(35);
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
  DealsTable = (await vite.ssrLoadModule('/src/views/DealsTable.tsx')).DealsTable;
  DealDrawer = (await vite.ssrLoadModule('/src/views/DealDrawer.tsx')).DealDrawer;
  formatMod = await vite.ssrLoadModule('/src/lib/format.ts');
  StandardReportsPanel = (await vite.ssrLoadModule('/src/views/StandardReportsPanel.tsx')).StandardReportsPanel;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

test('ai_draft label is non-generic in format.ts, Insights, and StandardReportsPanel', async () => {
  assert.equal(formatMod.change('ai_draft', null, null), 'AI下書きを確定');
  assert.equal(formatMod.change('ai_draft', null, 'AI下書きを確定（修正なし）'), 'AI下書きを確定（修正なし）');
  assert.notEqual(formatMod.change('ai_draft', null, null), '');

  handler = (method, path) => {
    if (method === 'GET' && path.startsWith('/api/reports?')) {
      return jsonResponse(200, {
        range: { from: '2026-12-01', to: '2026-12-30', days: 30 },
        conversion: { won_count: 0, won_amount: 0, lost_count: 0, lost_amount: 0, win_rate_pct: null, avg_won_amount: null, avg_cycle_days: null },
        lossReasons: [],
        stageAging: [],
        activity: [{ kind: 'ai_draft', count: 3 }],
        byOwner: [],
      });
    }
    if (method === 'GET' && path.startsWith('/api/deals/review')) {
      return jsonResponse(200, {
        since_date: '2026-12-23', today: '2026-12-30',
        summary: { open_count: 1, stalled_count: 0, next_step_overdue_count: 0, overdue_count: 0, with_changes_count: 1 },
        items: [{
          id: 'd-rev-1', name: 'レビュー商談', account_name: '取引先A', owner_id: 'u-1', owner_name: '青木 陽',
          stage: 'discovery', amount: 100000, close_date: '2027-03-31', next_step: '確認', next_step_due_date: null,
          last_contact_at: '2026-12-29T00:00:00Z', quiet_days: 1, is_stalled: false, is_overdue: false, is_next_step_overdue: false,
          changes: [{ id: 1, kind: 'ai_draft', body: 'AI下書きを確定（修正なし）', old_value: null, new_value: null, created_at: '2026-12-30T00:00:00Z', actor: '青木 陽' }],
        }],
      });
    }
    if (method === 'GET' && path.startsWith('/api/deals/priority-review')) return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path.startsWith('/api/snapshots')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/dashboard-layout')) return jsonResponse(200, { layout: null });
    if (method === 'GET' && path.startsWith('/api/standard-reports/catalog')) {
      return jsonResponse(200, {
        sources: [{ id: 'activities', label: '活動', dimensions: [{ id: 'activities.kind', label: '種別' }], measures: [{ id: 'activities.count', label: '件数' }], filterFields: [] }],
        templates: [],
      });
    }
    if (method === 'GET' && path.startsWith('/api/standard-reports/saved')) return jsonResponse(200, { items: [] });
    if (method === 'POST' && path === '/api/standard-reports/run') {
      return jsonResponse(200, {
        source: 'activities',
        dimensions: ['activities.kind'],
        measures: ['activities.count'],
        rows: [{ 'activities.kind': 'ai_draft', 'activities.count': 3 }],
        totals: { 'activities.count': 3 },
        truncated: false,
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  // Insights imports gridstack (not SSR-compatible); verify its KIND_LABEL mapping directly alongside live StandardReportsPanel DOM.
  const insightsSrc = readFileSync(resolve(ROOT, 'src/views/Insights.tsx'), 'utf8');
  assert.match(insightsSrc, /const KIND_LABEL:[\s\S]*?\bai_draft:\s*'AI下書き確定'/);
  assert.equal(insightsSrc.includes("ai_draft: '活動を記録しました'"), false);

  const sr = await mount(StandardReportsPanel, { me, rev: 0, say() {} });
  try {
    await flush(50);
    const srSrc = readFileSync(resolve(ROOT, 'src/views/StandardReportsPanel.tsx'), 'utf8');
    assert.match(srSrc, /const ACTIVITY_KIND_LABEL:[\s\S]*?\bai_draft:\s*'AI下書き確定'/);
    const runBtn = [...sr.container.querySelectorAll('button')].find((b) => b.textContent?.includes('集計を実行')) as HTMLButtonElement | undefined;
    if (runBtn) {
      await act(async () => { runBtn.click(); });
      await flush(50);
      const srText = sr.container.textContent ?? '';
      assert.ok(srText.includes('AI下書き確定'), srText);
      assert.equal(srText.includes('ai_draft'), false, srText);
    }
  } finally {
    await act(async () => { sr.root.unmount(); });
    sr.container.remove();
  }
});

test('Condition P DOM: DealsTable badge -> DealDrawer -> AgentDraftPanel evidence -> revise -> 3-way compare -> apply; HTML/URL stay plain text', async () => {
  const deal = {
    id: 'deal-p1', name: '停滞商談P', account_id: 'acc-1', account_name: '現在の取引先株式会社',
    owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 500000,
    close_date: '2027-03-31', next_step: '作成時の次の一手', next_step_due_date: null,
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version: 1, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 29, events: [],
  };
  const xssTitle = '<img src=x onerror="window.__xss=1"> https://example.invalid/phish タスク提案';
  let currentDraft: any = {
    id: 'draft-1', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'task.create', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 1, fieldNames: ['title', 'kind', 'priority'],
    baseValues: {}, proposedValues: { title: xssTitle, kind: 'todo', priority: 'normal' },
    evidenceVisible: true,
    evidenceRefs: [{ ref: 'note_document:00000000-0000-4000-8000-000000000101', kind: 'note_document', id: '00000000-0000-4000-8000-000000000101', cited: true, version: 1, title: '前回議事録' }],
    evidenceReadAt: '2026-12-30T00:00:00Z', fieldRestricted: false, premiseChanged: false,
    derivedFromId: null, humanEditedFields: [], expiresAt: '2027-01-06T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', payloadPurgedAt: null, isExpired: false,
  };
  let applyCalled = 0;

  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/agent-drafts/counts') return jsonResponse(200, { enabled: true, counts: { [deal.id]: 1 } });
    if (method === 'POST' && path === '/api/views/query') return jsonResponse(200, { items: [deal], total: 1, page: 1, pageSize: 25, hasMore: false });
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
    if (method === 'GET' && path.startsWith('/api/views?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: null }, canRevise: true, canApply: true, blockReason: null, drafts: [currentDraft] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
    if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) return jsonResponse(200, { entries: [], nextCursor: null, hasMore: false });
    if (method === 'GET' && path === `/api/deals/${deal.id}/documents`) return jsonResponse(200, [{ id: '00000000-0000-4000-8000-000000000101', deal_id: deal.id, account_id: null, title: '前回議事録', doc: { id: 'd', version: 1, title: '前回議事録', blocks: [] }, version: 1, created_by: 'u-1', created_by_name: '青木 陽', updated_by: 'u-1', updated_by_name: '青木 陽', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }]);
    if (method === 'POST' && path === `/api/proposals/${currentDraft.id}/revision`) {
      currentDraft = { ...currentDraft, id: 'draft-2', proposedValues: body.proposedValues, humanEditedFields: ['title'] };
      return jsonResponse(201, { proposal: currentDraft, supersededProposalId: 'draft-1' });
    }
    if (method === 'POST' && path === `/api/proposals/${currentDraft.id}/apply`) {
      applyCalled += 1;
      currentDraft = { ...currentDraft, status: 'applied' };
      return jsonResponse(200, { applied: true, status: 'applied', proposalId: currentDraft.id, effectKind: 'task.create', appliedAt: '2026-12-30T01:00:00Z', appliedBy: 'u-1', resultVersion: null, resultRef: 'task-1', result: { effectKind: 'task.create', status: 'applied', resultVersion: null, resultRef: 'task-1' }, idempotentReplay: false, proposal: currentDraft });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  let openedDealId = '';

  // 1. DealsTable shows badge "AI下書き 1件"
  const t = await mount(DealsTable, { me, owner: '', rev: 0, open: (id: string) => { openedDealId = id; }, go() {}, setOwner() {}, changed() {}, say() {} });
  try {
    assert.ok(t.container.textContent?.includes('AI下書き 1件'), t.container.textContent ?? '');
    const dealBtn = [...t.container.querySelectorAll('button')].find((b) => b.textContent?.includes('停滞商談P')) as HTMLButtonElement;
    assert.ok(dealBtn);
    await act(async () => { dealBtn.click(); });
    assert.equal(openedDealId, deal.id);
  } finally {
    await act(async () => { t.root.unmount(); });
    t.container.remove();
  }

  // 2. DealDrawer mounts AgentDraftPanel; HTML/URL stay plain text (no <img>, no <a>, __xss unset)
  const d = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() {}, say() {} });
  try {
    await flush(50);
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.ok(bodyText.includes('AI担当者が作成（朝礼AI担当）'), bodyText);
    assert.ok(bodyText.includes(xssTitle), bodyText);
    assert.equal((dom.window as any).__xss, undefined);
    assert.equal(dom.window.document.querySelector('img[src="x"]'), null);
    assert.equal(dom.window.document.querySelector('a[href*="example.invalid"]'), null);

    // 2b. Click evidence doc button -> opens DocumentsDialog with cited doc selected
    const evBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('前回議事録')) as HTMLButtonElement;
    assert.ok(evBtn);
    await act(async () => { evBtn.click(); });
    await flush(40);
    const docDialogs = [...dom.window.document.querySelectorAll('dialog[open]')];
    const docDialog = docDialogs.at(-1);
    assert.ok(docDialog, 'DocumentsDialog should open for cited doc');
    const closeDocBtn = (docDialog.querySelector('button[aria-label="閉じる"]') ?? [...docDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('閉じる'))) as HTMLButtonElement | undefined;
    if (closeDocBtn) {
      await act(async () => { closeDocBtn.click(); });
      await flush(20);
    }

    // 3. Revise draft
    const editBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('修正する')) as HTMLButtonElement;
    assert.ok(editBtn);
    await act(async () => { editBtn.click(); });
    await flush(20);
    const titleInput = [...dom.window.document.querySelectorAll('input')].find((el) => (el as HTMLInputElement).value === xssTitle) as HTMLInputElement;
    assert.ok(titleInput);
    await act(async () => { setNativeValue(titleInput, '修正後の安全なタスク'); });
    const saveRevBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('修正を保存')) as HTMLButtonElement;
    assert.ok(saveRevBtn);
    await act(async () => { saveRevBtn.click(); });
    await flush(40);
    // 4. Compare view opens automatically after saving revision (apply still requires explicit human click).
    assert.ok(dom.window.document.querySelector('[role="region"][aria-label="確定前の最終確認"]'), 'compare view should open automatically after revision save');
    assert.ok(dom.window.document.body.textContent?.includes('下書きの値：修正後の安全なタスク'), dom.window.document.body.textContent ?? '');
    const applyBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('この内容で確定する')) as HTMLButtonElement;
    assert.ok(applyBtn);
    await act(async () => { applyBtn.click(); });
    await flush(40);
    assert.equal(applyCalled, 1);
  } finally {
    await act(async () => { d.root.unmount(); });
    d.container.remove();
  }
});

test('Round 1 UI fixes [F-03/F-04/F-05/F-09/F-10/F-11]: form lock while applying, sibling lock while editing, idempotency key reuse on 503, changed() on reject, 3-way deal.update compare, maxLength=150 & due_date required', async () => {
  const deal = {
    id: 'deal-p2', name: 'Round2商談', account_id: 'acc-1', account_name: '現在の取引先株式会社',
    owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 500000,
    close_date: '2027-03-31', next_step: 'いまの次の一手', next_step_due_date: '2027-05-01',
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version: 2, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 29, events: [],
  };
  let dealDraft: any = {
    id: 'draft-du', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'deal.update', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 2, fieldNames: ['next_step', 'next_step_due_date'],
    baseValues: { next_step: '作成時の次の一手', next_step_due_date: '2027-04-01' },
    proposedValues: { next_step: '提案の次の一手', next_step_due_date: '2027-06-01' },
    evidenceVisible: true,
    evidenceRefs: [
      { ref: 'note_document:00000000-0000-4000-8000-000000000201', kind: 'note_document', id: '00000000-0000-4000-8000-000000000201', cited: true, version: 1, title: '選択検証議事録' },
      { ref: 'deal_event:99999', kind: 'deal_event', id: '99999', cited: false, eventKind: 'call', createdAt: '2026-12-20T00:00:00Z' },
    ],
    evidenceReadAt: '2026-12-30T00:00:00Z', fieldRestricted: false, premiseChanged: false,
    derivedFromId: null, humanEditedFields: [], expiresAt: '2027-01-06T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', payloadPurgedAt: null, isExpired: false,
  };
  let taskDraft: any = {
    id: 'draft-tc', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'task.create', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 2, fieldNames: ['title', 'kind', 'priority'],
    baseValues: {}, proposedValues: { title: '共存タスク案', kind: 'todo', priority: 'normal' },
    evidenceVisible: true, evidenceRefs: [], evidenceReadAt: '2026-12-30T00:00:00Z',
    fieldRestricted: false, premiseChanged: false, derivedFromId: null, humanEditedFields: [],
    expiresAt: '2027-01-06T00:00:00Z', createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z',
    payloadPurgedAt: null, isExpired: false,
  };

  let resolveApply!: (v: any) => void;
  const applyKeys: string[] = [];
  let applyAttempt = 0;
  let changedCalls = 0;

  handler = (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [dealDraft, taskDraft] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
    if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) return jsonResponse(200, { entries: [], nextCursor: null, hasMore: false });
    if (method === 'GET' && path === `/api/deals/${deal.id}/documents`) return jsonResponse(200, [{ id: '00000000-0000-4000-8000-000000000201', deal_id: deal.id, account_id: null, title: '選択検証議事録', doc: { id: 'd', version: 1, title: '選択検証議事録', blocks: [] }, version: 1, created_by: 'u-1', created_by_name: '青木 陽', updated_by: 'u-1', updated_by_name: '青木 陽', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }]);
    if (method === 'POST' && path === `/api/proposals/${dealDraft.id}/apply`) {
      applyAttempt += 1;
      applyKeys.push(String(body.idempotencyKey));
      if (applyAttempt === 1) {
        return new Promise((res) => { resolveApply = res; });
      }
      dealDraft = { ...dealDraft, status: 'applied' };
      return jsonResponse(200, { applied: true, status: 'applied', proposalId: dealDraft.id, effectKind: 'deal.update', appliedAt: '2026-12-30T01:00:00Z', appliedBy: 'u-1', resultVersion: 3, resultRef: null, result: { effectKind: 'deal.update', status: 'applied', resultVersion: 3, resultRef: null }, idempotentReplay: false, proposal: dealDraft });
    }
    if (method === 'POST' && path === `/api/proposals/${taskDraft.id}/reject`) {
      taskDraft = { ...taskDraft, status: 'rejected', decisionReasonCode: 'HUMAN_REJECTED' };
      return jsonResponse(200, { outcome: 'rejected', proposal: taskDraft });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const d = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() { changedCalls += 1; }, say() {} });
  try {
    await flush(60);

    // F-10: clicking activity evidence link shows focused/not-loaded notice with exact event id
    const actBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('電話') && b.textContent?.includes('12/20')) as HTMLButtonElement;
    assert.ok(actBtn, 'activity evidence button must exist');
    await act(async () => { actBtn.click(); });
    await flush(30);
    assert.ok(dom.window.document.body.textContent?.includes('#99999'), dom.window.document.body.textContent ?? '');

    // DocumentsDialog selects the cited document title
    const docBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('選択検証議事録')) as HTMLButtonElement;
    assert.ok(docBtn);
    await act(async () => { docBtn.click(); });
    await flush(40);
    const openDialog = [...dom.window.document.querySelectorAll('dialog[open]')].at(-1);
    assert.ok(openDialog && openDialog.textContent?.includes('選択検証議事録'));
    const closeDoc = (openDialog.querySelector('button[aria-label="閉じる"]') ?? [...openDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('閉じる'))) as HTMLButtonElement | undefined;
    if (closeDoc) await act(async () => { closeDoc.click(); });
    await flush(20);

    // F-04 & F-11: editing draft 1 locks draft 2 buttons, and empty due_date is rejected client-side; task title maxLength=150
    const editButtons = [...dom.window.document.querySelectorAll('button')].filter((b) => b.textContent?.includes('修正する')) as HTMLButtonElement[];
    assert.equal(editButtons.length, 2);
    await act(async () => { editButtons[0]!.click(); });
    await flush(20);
    const remainingEditBtns = [...dom.window.document.querySelectorAll('button')].filter((b) => b.textContent?.includes('修正する')) as HTMLButtonElement[];
    assert.ok(remainingEditBtns.every((b) => b.disabled), 'sibling draft edit button must be locked while editing');
    const revForm = [...dom.window.document.querySelectorAll('form')].find((f) => f.textContent?.includes('AI担当者の下書きを修正')) as HTMLFormElement;
    assert.ok(revForm, 'AgentDraftRevisionForm must be mounted');
    const dueInput = revForm.querySelector('input[type="date"][required]') as HTMLInputElement;
    assert.ok(dueInput, 'due_date input inside AgentDraftRevisionForm must exist');
    await act(async () => { setNativeValue(dueInput, ''); });
    await flush(15);
    const saveRevBtn2 = [...revForm.querySelectorAll('button')].find((b) => b.textContent?.includes('修正を保存')) as HTMLButtonElement;
    assert.ok(saveRevBtn2);
    await act(async () => { saveRevBtn2.click(); });
    await flush(20);
    assert.ok(dom.window.document.body.textContent?.includes('期限は空にできません'), dom.window.document.body.textContent?.slice(-500) ?? '');
    const cancelEdit = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'キャンセル') as HTMLButtonElement;
    await act(async () => { cancelEdit.click(); });
    await flush(20);

    // Verify task title maxLength=150
    const editBtns2 = [...dom.window.document.querySelectorAll('button')].filter((b) => b.textContent?.includes('修正する')) as HTMLButtonElement[];
    await act(async () => { editBtns2[1]!.click(); });
    await flush(20);
    const taskTitleInput = [...dom.window.document.querySelectorAll('input')].find((el) => (el as HTMLInputElement).value === '共存タスク案') as HTMLInputElement;
    assert.equal(taskTitleInput.maxLength, 150);
    const cancelEdit2 = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'キャンセル') as HTMLButtonElement;
    await act(async () => { cancelEdit2.click(); });
    await flush(20);

    // F-03 & F-05 & 3-way deal.update compare: start confirm, apply -> deferred -> form fieldset disabled -> 503 preserves key -> retry reuses exact same key
    const confirmBtns = [...dom.window.document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '確定する') as HTMLButtonElement[];
    await act(async () => { confirmBtns[0]!.click(); });
    await flush(20);
    const bodyTxt = dom.window.document.body.textContent ?? '';
    assert.ok(bodyTxt.includes('いまの値：いまの次の一手'));
    assert.ok(bodyTxt.includes('作成時の値：作成時の次の一手'));
    assert.ok(bodyTxt.includes('下書きの値：提案の次の一手'));

    const applyExec = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('この内容で確定する')) as HTMLButtonElement;
    await act(async () => { applyExec.click(); });
    await flush(25);
    const dealFieldset = dom.window.document.querySelector('form fieldset') as HTMLFieldSetElement;
    assert.equal(dealFieldset.disabled, true, 'F-03: deal form fieldset must be disabled during AI draft apply');
    const closeBtn = dom.window.document.querySelector('button[aria-label="閉じる"]') as HTMLButtonElement;
    await act(async () => { closeBtn.click(); });
    await flush(15);
    assert.ok(dom.window.document.body.textContent?.includes('AI下書きを確定しています。完了するまでお待ちください。'));

    resolveApply(jsonResponse(503, { error: '再試行してください。', code: 'APPLY_RETRY_REQUIRED' }));
    await flush(40);
    assert.equal(dealFieldset.disabled, false);
    const retryExec = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('この内容で確定する')) as HTMLButtonElement;
    assert.ok(retryExec, 'F-05: confirmation dialog and idempotency key must stay open after 503 APPLY_RETRY_REQUIRED');
    await act(async () => { retryExec.click(); });
    await flush(40);
    assert.equal(applyKeys.length, 2);
    assert.equal(applyKeys[0], applyKeys[1], 'F-05: retry must reuse exact same idempotencyKey');

    // F-09: rejecting the remaining task draft requires inline confirmation and invokes parent changed()
    const rejectBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '却下する') as HTMLButtonElement;
    assert.ok(rejectBtn);
    const beforeChanged = changedCalls;
    await act(async () => { rejectBtn.click(); });
    await flush(25);
    const confirmRejectRegion = dom.window.document.querySelector('[role="region"][aria-label="却下の確認"]');
    assert.ok(confirmRejectRegion, 'reject click should open inline confirmation');
    const confirmRejectBtn = [...confirmRejectRegion.querySelectorAll('button')].find((b) => b.textContent?.trim() === '却下を確定する') as HTMLButtonElement;
    assert.ok(confirmRejectBtn);
    await act(async () => { confirmRejectBtn.click(); });
    await flush(40);
    assert.ok(changedCalls > beforeChanged, 'F-09: reject/close must invoke parent changed()');
  } finally {
    await act(async () => { d.root.unmount(); });
    d.container.remove();
  }
});

test('Round 2 UI fixes [R2-01/R2-02/R2-03/F-10]: stage/save locked while editing, revision form disabled while saving, discard button blocked during apply, comment focus & consecutive jumps', async () => {
  const deal = {
    id: 'deal-r2', name: 'Round3商談', account_id: 'acc-1', account_name: '現在の取引先株式会社',
    owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 500000,
    close_date: '2027-03-31', next_step: 'いまの次の一手', next_step_due_date: '2027-05-01',
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version: 2, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 29, events: [],
  };
  let draftRev: any = {
    id: 'draft-r2-1', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'task.create', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 2, fieldNames: ['title', 'kind', 'priority'],
    baseValues: {}, proposedValues: { title: '修正ロック検証', kind: 'todo', priority: 'normal' },
    evidenceVisible: true,
    evidenceRefs: [
      { ref: 'deal_event:501', kind: 'deal_event', id: '501', cited: true, eventKind: 'note', createdAt: '2026-12-20T00:00:00Z' },
      { ref: 'deal_event:502', kind: 'deal_event', id: '502', cited: false, eventKind: 'call', createdAt: '2026-12-21T00:00:00Z' },
      { ref: 'deal_event:503', kind: 'deal_event', id: '503', cited: false, eventKind: 'meeting', createdAt: '2026-12-22T00:00:00Z' },
      { ref: 'deal_event:504', kind: 'deal_event', id: '504', cited: false, eventKind: 'email', createdAt: '2026-12-23T00:00:00Z' },
    ],
    evidenceReadAt: '2026-12-30T00:00:00Z', fieldRestricted: false, premiseChanged: false,
    derivedFromId: null, humanEditedFields: [], expiresAt: '2027-01-06T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', payloadPurgedAt: null, isExpired: false,
  };
  let resolveRev!: (v: any) => void;
  let resolveApply!: (v: any) => void;
  let resolvePatch!: (v: any) => void;
  let agentDraftsStatus = 200;
  let closed = 0;

  handler = (method, path) => {
    if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
    if (method === 'PATCH' && path === `/api/deals/${deal.id}`) return new Promise((res) => { resolvePatch = res; });
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) {
      if (agentDraftsStatus === 404) return jsonResponse(404, { error: '商談が見つかりません。' });
      return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [draftRev] });
    }
    if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
    if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline/events/`)) {
      const evId = path.split('/').pop() ?? '';
      return jsonResponse(200, {
        entry: {
          id: `evt_${evId}`,
          summary: `活動 #${evId}`,
          content: { body: { text: `活動 #${evId} 本文` } },
          recordedAt: '2026-12-20T00:00:00.000Z',
          actor: { label: '青木 陽' },
        },
      });
    }
    if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) {
      const scope = { tenantId: 't1', subject: { type: 'deal', id: deal.id } };
      return jsonResponse(200, {
        scope,
        viewId: 'tv_round3',
        accessVersion: 'av_round3',
        entries: [
          { schemaVersion: 1, id: 'evt_504', scope, projectionVersion: 1, family: 'activity', eventType: 'rock.email', recordedAt: '2026-12-23T00:00:00.000Z', audience: 'participants', actor: { kind: 'user', label: '青木 陽' }, summary: 'メールを記録しました', source: { name: 'rock-deal-event', eventId: '504' }, contentState: 'visible', content: { kind: 'activity', body: { format: 'plain', text: '対象メール本文' } } },
          { schemaVersion: 1, id: 'evt_503', scope, projectionVersion: 1, family: 'activity', eventType: 'rock.meeting', recordedAt: '2026-12-22T00:00:00.000Z', audience: 'participants', actor: { kind: 'user', label: '青木 陽' }, summary: '面談を記録しました', source: { name: 'rock-deal-event', eventId: '503' }, contentState: 'visible', content: { kind: 'activity', body: { format: 'plain', text: '対象面談本文' } } },
          { schemaVersion: 1, id: 'evt_502', scope, projectionVersion: 1, family: 'activity', eventType: 'rock.call', recordedAt: '2026-12-21T00:00:00.000Z', audience: 'participants', actor: { kind: 'user', label: '青木 陽' }, summary: '電話を記録しました', source: { name: 'rock-deal-event', eventId: '502' }, contentState: 'visible', content: { kind: 'activity', body: { format: 'plain', text: '対象電話本文' } } },
          { schemaVersion: 1, id: 'evt_501', scope, projectionVersion: 1, family: 'comment', eventType: 'comment.created', recordedAt: '2026-12-20T00:00:00.000Z', audience: 'internal', actor: { kind: 'user', label: '青木 陽' }, summary: 'メモを追加しました', source: { name: 'rock-deal-event', eventId: '501' }, contentState: 'visible', content: { kind: 'comment', body: { format: 'plain', text: '対象メモ本文' } } },
        ],
        nextCursor: null,
        capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 },
      });
    }
    if (method === 'POST' && path === `/api/proposals/${draftRev.id}/revision`) {
      return new Promise((res) => { resolveRev = res; });
    }
    if (method === 'POST' && path === `/api/proposals/${draftRev.id}/apply`) {
      return new Promise((res) => { resolveApply = res; });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const d = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() { closed += 1; }, changed() {}, say() {} });
  try {
    await flush(80);

    // F-10: real timeline-kit v1 entries (NO findVisibleEntry override) for all 4 kinds (note/call/meeting/email)
    const tlEl = dom.window.document.querySelector('timeline-kit') as any;
    assert.ok(tlEl, 'timeline-kit element must be mounted');
    const waitRow = async (entryId: string) => {
      for (let i = 0; i < 20; i++) {
        const found = tlEl.findVisibleEntry(entryId) as HTMLElement | null;
        if (found) return found;
        await flush(15);
      }
      return null;
    };
    const noteRow = await waitRow('evt_501');
    const callRow = await waitRow('evt_502');
    const meetingRow = await waitRow('evt_503');
    const emailRow = await waitRow('evt_504');
    assert.ok(noteRow && callRow && meetingRow && emailRow, 'all 4 real timeline-kit entry rows must render and be found via findVisibleEntry');

    const findEvBtn = (label: string, dateHint: string) => [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes(label) && b.textContent?.includes(dateHint)) as HTMLButtonElement;
    const jumps: Array<[string, string, HTMLElement]> = [
      ['メモ', '12/20', noteRow],
      ['電話', '12/21', callRow],
      ['面談', '12/22', meetingRow],
      ['メール', '12/23', emailRow],
    ];
    let prevRow: HTMLElement | null = null;
    for (const [lbl, hint, row] of jumps) {
      const btn = findEvBtn(lbl, hint);
      assert.ok(btn, `evidence button ${lbl} ${hint} must exist`);
      await act(async () => { btn.click(); });
      await flush(20);
      assert.equal(row.classList.contains('is-focused'), true, `F-10: ${lbl} row must receive is-focused`);
      assert.equal(dom.window.document.body.textContent?.includes('見つかりませんでした'), false);
      if (prevRow) assert.equal(prevRow.classList.contains('is-focused'), false, 'F-10: consecutive jump must clear prior is-focused');
      prevRow = row;
    }

    // R2-01: while editing, stage buttons and deal save button are disabled
    const editBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('修正する')) as HTMLButtonElement;
    await act(async () => { editBtn.click(); });
    await flush(20);
    const stageGroup = dom.window.document.querySelector('[role="group"][aria-label="ステージ"]');
    const stageButtons = stageGroup ? [...stageGroup.querySelectorAll('button')] as HTMLButtonElement[] : [];
    assert.ok(stageButtons.length > 0 && stageButtons.every((b) => b.disabled), 'R2-01: stage buttons must be disabled while editing AI draft');
    const saveDealBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '変更を保存') as HTMLButtonElement;
    assert.equal(saveDealBtn.disabled, true, 'R2-01: deal save button must be disabled while editing AI draft');

    // R2-02: deferred revision save disables the entire revision form fieldset
    const revForm = [...dom.window.document.querySelectorAll('form')].find((f) => f.textContent?.includes('AI担当者の下書きを修正')) as HTMLFormElement;
    const revSaveBtn = [...revForm.querySelectorAll('button')].find((b) => b.textContent?.includes('修正を保存')) as HTMLButtonElement;
    await act(async () => { revSaveBtn.click(); });
    await flush(20);
    const revFieldset = revForm.querySelector('fieldset') as HTMLFieldSetElement;
    assert.equal(revFieldset.disabled, true, 'R2-02: revision form fieldset must be disabled while saving');
    // Refresh returns premiseChanged: true -> clears editingId lock cleanly!
    draftRev = { ...draftRev, premiseChanged: true };
    resolveRev(jsonResponse(201, { proposal: draftRev, supersededProposalId: 'old' }));
    await flush(50);
    assert.ok(dom.window.document.body.textContent?.includes('前提が変わりました'));
    assert.equal(stageButtons.every((b) => !b.disabled), true, 'R2-01: stage buttons unlock after stale edit clears');

    // R2-03: open confirm -> trigger discard prompt -> start deferred apply -> discard button disappears & drawer stays open!
    draftRev = { ...draftRev, id: 'draft-r2-1', premiseChanged: false };
    await act(async () => { d.root.unmount(); });
    d.container.remove();

    const d2 = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() { closed += 1; }, changed() {}, say() {} });
    try {
      await flush(60);
      const cBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '確定する') as HTMLButtonElement;
      await act(async () => { cBtn.click(); });
      await flush(20);
      const closeBtn = dom.window.document.querySelector('button[aria-label="閉じる"]') as HTMLButtonElement;
      await act(async () => { closeBtn.click(); });
      await flush(20);
      assert.ok(dom.window.document.body.textContent?.includes('破棄して閉じる'), 'discard prompt shown before apply starts');
      const execBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('この内容で確定する')) as HTMLButtonElement;
      await act(async () => { execBtn.click(); });
      await flush(25);
      const discardDuringApply = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '破棄して閉じる');
      assert.equal(discardDuringApply, undefined, 'R2-03: discard button must be hidden/removed while apply is in flight');
      assert.equal(closed, 0, 'R2-03: drawer must remain open during in-flight apply');
      draftRev = { ...draftRev, status: 'applied' };
      resolveApply(jsonResponse(200, { applied: true, status: 'applied', proposalId: draftRev.id, effectKind: 'task.create', appliedAt: '2026-12-30T01:00:00Z', appliedBy: 'u-1', resultVersion: null, resultRef: 't-1', result: { effectKind: 'task.create', status: 'applied', resultVersion: null, resultRef: 't-1' }, idempotentReplay: false, proposal: draftRev }));
      await flush(40);
    } finally {
      await act(async () => { d2.root.unmount(); });
      d2.container.remove();
    }

    // R2-01 (404 recovery & in-flight deal update blocks edit):
    draftRev = { ...draftRev, id: 'draft-r2-404', status: 'open', premiseChanged: false };
    agentDraftsStatus = 200;
    const d3 = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() { closed += 1; }, changed() {}, say() {} });
    try {
      await flush(60);
      // (a) When a deal stage PATCH is in flight, AgentDraftPanel edit/apply/reject buttons are disabled
      const sg3 = dom.window.document.querySelector('[role="group"][aria-label="ステージ"]')!;
      const stageBtns3 = [...sg3.querySelectorAll('button')] as HTMLButtonElement[];
      const targetStageBtn = stageBtns3.find((b) => b.textContent?.includes('提案'))!;
      await act(async () => { targetStageBtn.click(); });
      await flush(20);
      const editDuringStage = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('修正する')) as HTMLButtonElement;
      assert.equal(editDuringStage.disabled, true, 'R2-01: cannot start editing while deal stage PATCH is in flight');

      // (b) Resolve stage PATCH with bumped version while next /agent-drafts returns 404 -> card hides and stage/save unlock!
      agentDraftsStatus = 404;
      deal.version = 3;
      deal.stage = 'proposal';
      resolvePatch(jsonResponse(200, deal));
      await flush(60);
      const stageBtnsAfter404 = [...dom.window.document.querySelector('[role="group"][aria-label="ステージ"]')!.querySelectorAll('button')] as HTMLButtonElement[];
      const saveAfter404 = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '変更を保存') as HTMLButtonElement;
      assert.equal(stageBtnsAfter404.every((b) => !b.disabled), true, 'R2-01: stage buttons must unlock after 404');
      assert.equal(saveAfter404.disabled, false, 'R2-01: save button must unlock after 404');
      assert.equal(dom.window.document.body.textContent?.includes('AI担当者の下書き'), false, 'card hides on 404');
    } finally {
      await act(async () => { d3.root.unmount(); });
      d3.container.remove();
    }
  } finally {
    try { await act(async () => { d.root.unmount(); }); } catch { /* already unmounted */ }
    d.container.remove();
  }
});

test('Round 4 UI fixes [R4-01/R4-02]: active edit/confirm locks clear on same-panel 404 and available:false; stale out-of-order refresh cannot overwrite newer state', async () => {
  const mkDeal = (version: number, stage = 'discovery') => ({
    id: 'deal-r4', name: 'Round4商談', account_id: 'acc-1', account_name: '現在の取引先株式会社',
    owner_id: 'u-1', owner_name: '青木 陽', stage, amount: 500000,
    close_date: '2027-03-31', next_step: 'いまの次の一手', next_step_due_date: '2027-05-01',
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 29, events: [],
  });
  const mkDraft = (status: string, id = 'draft-r4-1') => ({
    id, dealId: 'deal-r4', dealName: 'Round4商談', accountName: '現在の取引先株式会社',
    effectKind: 'task.create', originKind: 'agent', status, decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 1, fieldNames: ['title', 'kind', 'priority'],
    baseValues: {}, proposedValues: { title: 'R4検証タスク', kind: 'todo', priority: 'normal' },
    evidenceVisible: true,
    evidenceRefs: [{ ref: 'deal_event:601', kind: 'deal_event', id: '601', cited: true, eventKind: 'note', createdAt: '2026-12-20T00:00:00Z' }],
    evidenceReadAt: '2026-12-30T00:00:00Z', fieldRestricted: false, premiseChanged: false,
    derivedFromId: null, humanEditedFields: [], expiresAt: '2027-01-06T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', payloadPurgedAt: null, isExpired: false,
  });
  const mkRuleProposal = () => ({
    id: 'rule-r4-1', dealId: 'deal-r4', effectKind: 'task.create', status: 'open',
    decisionReasonCode: null, baseVersion: 2, fieldNames: ['title', 'kind', 'priority'], baseValues: {},
    proposedValues: { title: 'ルール適用で版更新', kind: 'todo', priority: 'normal' },
    reasons: ['ルールによる提案'], hiddenFields: [], derivedFromId: null, humanEditedFields: [],
    expiresAt: '2027-01-06T00:00:00Z', createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z',
    payloadPurgedAt: null, isExpired: false,
  });

  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const assertLocks = (locked: boolean, label: string) => {
    const sg = dom.window.document.querySelector('[role="group"][aria-label="ステージ"]');
    assert.ok(sg, `${label}: stage group must exist`);
    const stageBtns = [...sg.querySelectorAll('button')] as HTMLButtonElement[];
    assert.ok(stageBtns.length > 0 && stageBtns.every((b) => b.disabled === locked), `${label}: stage buttons disabled=${locked}`);
    const saveBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '変更を保存') as HTMLButtonElement;
    assert.ok(saveBtn, `${label}: save button must exist`);
    assert.equal(saveBtn.disabled, locked, `${label}: save button disabled=${locked}`);
  };

  // R4-02: 4 same-panel cases (editing/confirming x 404/available:false) triggered via ProposalPanel apply bumping deal.version
  const matrix: Array<{ mode: 'edit' | 'confirm'; hideWith: '404' | 'unavailable' }> = [
    { mode: 'edit', hideWith: '404' },
    { mode: 'confirm', hideWith: '404' },
    { mode: 'edit', hideWith: 'unavailable' },
    { mode: 'confirm', hideWith: 'unavailable' },
  ];
  for (const tc of matrix) {
    let deal = mkDeal(2);
    let availability = true;
    let draftsStatus = 200;
    const draft = mkDraft('open', `draft-r4-${tc.mode}-${tc.hideWith}`);
    const ruleProp = mkRuleProposal();
    let ruleApplied = false;
    handler = (method, path) => {
      if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
      if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
      if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
      if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
      if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
      if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
      if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: availability, tenantEnabled: availability, syntheticDeclarationValid: availability, applyEnabled: availability, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
      if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [{ ...ruleProp, status: ruleApplied ? 'applied' : 'open' }] });
      if (method === 'POST' && path === `/api/proposals/${ruleProp.id}/apply`) {
        ruleApplied = true;
        if (tc.hideWith === '404') draftsStatus = 404;
        else availability = false;
        deal = mkDeal(3);
        return jsonResponse(200, { applied: true, status: 'applied', proposalId: ruleProp.id, effectKind: 'task.create', appliedAt: '2026-12-30T01:00:00Z', appliedBy: 'u-1', resultVersion: null, resultRef: 't-r4', result: { effectKind: 'task.create', status: 'applied', resultVersion: null, resultRef: 't-r4' }, idempotentReplay: false, proposal: { ...ruleProp, status: 'applied' } });
      }
      if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) {
        if (draftsStatus === 404) return jsonResponse(404, { error: '商談が見つかりません。' });
        return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [draft] });
      }
      if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
      if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) {
        const scope = { tenantId: 't1', subject: { type: 'deal', id: deal.id } };
        return jsonResponse(200, { scope, viewId: 'tv_r4', accessVersion: 'av_r4', entries: [], nextCursor: null, capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 } });
      }
      return jsonResponse(404, { error: 'not found' });
    };

    const inst = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() {}, say() {} });
    try {
      await flush(60);
      const triggerText = tc.mode === 'edit' ? '修正する' : '確定する';
      const triggerBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes(triggerText)) as HTMLButtonElement;
      assert.ok(triggerBtn, `R4-02 ${tc.mode}/${tc.hideWith}: trigger button must exist`);
      await act(async () => { triggerBtn.click(); });
      await flush(25);
      assertLocks(true, `R4-02 ${tc.mode}/${tc.hideWith} locked before reload`);

      // Trigger reload on the SAME mounted DealDrawer/AgentDraftPanel via ProposalPanel apply (bumps deal.version 2 -> 3)
      const ruleApplyBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '適用') as HTMLButtonElement;
      assert.ok(ruleApplyBtn, `R4-02 ${tc.mode}/${tc.hideWith}: rule proposal apply button must exist`);
      await act(async () => { ruleApplyBtn.click(); });
      await flush(25);
      const ruleConfirmBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('この内容で適用する')) as HTMLButtonElement;
      assert.ok(ruleConfirmBtn, `R4-02 ${tc.mode}/${tc.hideWith}: rule proposal confirm button must exist`);
      await act(async () => { ruleConfirmBtn.click(); });
      await flush(80);
      assert.equal(dom.window.document.body.textContent?.includes('AI担当者の下書き'), false, `R4-02 ${tc.mode}/${tc.hideWith}: card must hide`);
      assertLocks(false, `R4-02 ${tc.mode}/${tc.hideWith} unlocked after hide`);
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // R4-01: out-of-order refresh — stage PATCH triggers stale Request A ('open', ignoring AbortSignal); reject triggers Request B ('rejected'); resolving A must NOT overwrite!
  {
    let deal = mkDeal(2, 'discovery');
    let currentStatus: 'open' | 'rejected' = 'open';
    let draftCalls = 0;
    let resolveStaleA!: (v: any) => void;
    let staleACreated = false;
    handler = (method, path) => {
      if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
      if (method === 'PATCH' && path === `/api/deals/${deal.id}`) {
        deal = mkDeal(3, 'proposal');
        return jsonResponse(200, deal);
      }
      if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
      if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
      if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: deal.stage, stageLabel: '提案', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
      if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
      if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
      if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
      if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [] });
      if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) {
        draftCalls += 1;
        if (draftCalls === 2) {
          // Request A (triggered by stage PATCH dealVersion bump): deferred and intentionally ignores AbortSignal
          staleACreated = true;
          return new Promise((res) => { resolveStaleA = res; });
        }
        return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [mkDraft(currentStatus, 'draft-r4-race')] });
      }
      if (method === 'POST' && path === '/api/proposals/draft-r4-race/reject') {
        currentStatus = 'rejected';
        return jsonResponse(200, { outcome: 'rejected', proposal: mkDraft('rejected', 'draft-r4-race') });
      }
      if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
      if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) {
        const scope = { tenantId: 't1', subject: { type: 'deal', id: deal.id } };
        return jsonResponse(200, { scope, viewId: 'tv_r4_race', accessVersion: 'av_r4_race', entries: [], nextCursor: null, capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 } });
      }
      return jsonResponse(404, { error: 'not found' });
    };

    const inst = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() {}, say() {} });
    try {
      await flush(60);
      assert.ok([...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.trim() === '確定する'), 'R4-01: initially open');

      // Stage PATCH bumps deal.version 2 -> 3, triggering stale Request A while busy resets to false
      const sg = dom.window.document.querySelector('[role="group"][aria-label="ステージ"]')!;
      const proposalStageBtn = [...sg.querySelectorAll('button')].find((b) => b.textContent?.includes('提案')) as HTMLButtonElement;
      await act(async () => { proposalStageBtn.click(); });
      await flush(40);
      assert.equal(staleACreated, true, 'R4-01: stale Request A must be in flight');

      // Reject draft -> triggers newer Request B which finishes first with status='rejected'
      const rejectBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('却下')) as HTMLButtonElement;
      assert.ok(rejectBtn, 'R4-01: reject button must exist');
      await act(async () => { rejectBtn.click(); });
      await flush(60);
      assert.equal([...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.trim() === '確定する'), false, 'R4-01: rejected state hides confirm button');
      assert.ok(dom.window.document.body.textContent?.includes('却下'), 'R4-01: rejected badge/notice visible');

      // Now resolve stale Request A with old 'open' draft -> generation guard must ignore it!
      await act(async () => {
        resolveStaleA(jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: 2, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [mkDraft('open', 'draft-r4-race')] }));
      });
      await flush(50);
      assert.equal([...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.trim() === '確定する'), false, 'R4-01: stale open response must NOT restore confirm button');
      assert.equal([...dom.window.document.querySelectorAll('button')].some((b) => b.textContent?.includes('修正する')), false, 'R4-01: stale open response must NOT restore edit button');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }
});

test('PR #53 P2-3: initial load errors render alert + retry button and recover; 404 and unavailable stay hidden silently', async () => {
  const deal = {
    id: 'deal-p2-err', name: '初期読込検証商談', account_id: 'acc-1', account_name: '現在の取引先株式会社',
    owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 500000,
    close_date: '2027-03-31', next_step: 'いまの次の一手', next_step_due_date: '2027-05-01',
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version: 1, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 29, events: [],
  };
  const draft = {
    id: 'draft-p2-err', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'task.create', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 1, fieldNames: ['title', 'kind', 'priority'],
    baseValues: {}, proposedValues: { title: '再試行後に表示される下書き', kind: 'todo', priority: 'normal' },
    evidenceVisible: true,
    evidenceRefs: [{ ref: 'deal_event:701', kind: 'deal_event', id: '701', cited: true, eventKind: 'note', createdAt: '2026-12-20T00:00:00Z' }],
    evidenceReadAt: '2026-12-30T00:00:00Z', fieldRestricted: false, premiseChanged: false,
    derivedFromId: null, humanEditedFields: [], expiresAt: '2027-01-06T00:00:00Z',
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z', payloadPurgedAt: null, isExpired: false,
  };
  const me = { user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };

  const mountWithModes = async (
    availMode: 'ok' | 'unavailable' | '500',
    draftsMode: 'ok' | '404' | '500' | 'throw',
  ) => {
    let curAvail = availMode;
    let curDrafts = draftsMode;
    handler = (method, path) => {
      if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
      if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
      if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
      if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
      if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
      if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
      if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
      if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
      if (method === 'GET' && path === '/api/proposals/availability') {
        if (curAvail === '500') return jsonResponse(500, { error: '一時的な障害です。' });
        const ok = curAvail === 'ok';
        return jsonResponse(200, { available: ok, tenantEnabled: ok, syntheticDeclarationValid: ok, applyEnabled: ok, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
      }
      if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [] });
      if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) {
        if (curDrafts === 'throw') throw new TypeError('network down');
        if (curDrafts === '500') return jsonResponse(500, { error: '下書き取得に失敗しました。' });
        if (curDrafts === '404') return jsonResponse(404, { error: '商談が見つかりません。' });
        return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts: [draft] });
      }
      if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
      if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) {
        const scope = { tenantId: 't1', subject: { type: 'deal', id: deal.id } };
        return jsonResponse(200, { scope, viewId: 'tv_p2', accessVersion: 'av_p2', entries: [], nextCursor: null, capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 } });
      }
      return jsonResponse(404, { error: 'not found' });
    };
    const inst = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() {}, say() {} });
    await flush(60);
    return { inst, recover: () => { curAvail = 'ok'; curDrafts = 'ok'; } };
  };

  const agentSection = () => [...dom.window.document.querySelectorAll('section')].find((s) => s.textContent?.includes('AI担当者の下書き')) ?? null;

  // (1) Initial availability 500 -> shows alert + retry button -> clicking retry recovers
  {
    const { inst, recover } = await mountWithModes('500', 'ok');
    try {
      const sec = agentSection();
      assert.ok(sec, 'availability 500 shows panel header');
      assert.ok(sec.querySelector('[role="alert"]')?.textContent?.includes('一時的な障害'), 'availability 500 shows alert');
      const retryBtn = [...sec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '再試行') as HTMLButtonElement;
      assert.ok(retryBtn, 'availability 500 shows retry button');
      recover();
      await act(async () => { retryBtn.click(); });
      await flush(60);
      assert.ok(dom.window.document.body.textContent?.includes('再試行後に表示される下書き'), 'retry recovers after availability 500');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // (2) Initial agent-drafts 500 -> shows alert + retry button -> clicking retry recovers
  {
    const { inst, recover } = await mountWithModes('ok', '500');
    try {
      const sec = agentSection();
      assert.ok(sec, 'drafts 500 shows panel header');
      assert.ok(sec.querySelector('[role="alert"]')?.textContent?.includes('下書き取得に失敗'), 'drafts 500 shows alert');
      const retryBtn = [...sec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '再試行') as HTMLButtonElement;
      assert.ok(retryBtn, 'drafts 500 shows retry button');
      recover();
      await act(async () => { retryBtn.click(); });
      await flush(60);
      assert.ok(dom.window.document.body.textContent?.includes('再試行後に表示される下書き'), 'retry recovers after drafts 500');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // (3) Initial agent-drafts network throw -> shows alert + retry button -> clicking retry recovers
  {
    const { inst, recover } = await mountWithModes('ok', 'throw');
    try {
      const sec = agentSection();
      assert.ok(sec, 'network error shows panel header');
      const alertText = sec.querySelector('[role="alert"]')?.textContent ?? '';
      assert.ok(alertText.length > 0, 'network error shows alert');
      const retryBtn = [...sec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '再試行') as HTMLButtonElement;
      assert.ok(retryBtn, 'network error shows retry button');
      recover();
      await act(async () => { retryBtn.click(); });
      await flush(60);
      assert.ok(dom.window.document.body.textContent?.includes('再試行後に表示される下書き'), 'retry recovers after network throw');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // (4) Initial 404 stays silently hidden (no header, no alert, no retry button)
  {
    const { inst } = await mountWithModes('ok', '404');
    try {
      assert.equal(agentSection(), null, '404 stays hidden');
      assert.equal(dom.window.document.body.textContent?.includes('再試行'), false, '404 shows no retry button');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // (5) Initial available:false stays silently hidden (no header, no alert, no retry button)
  {
    const { inst } = await mountWithModes('unavailable', 'ok');
    try {
      assert.equal(agentSection(), null, 'available:false stays hidden');
      assert.equal(dom.window.document.body.textContent?.includes('再試行'), false, 'available:false shows no retry button');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }
});

test('AgentDraftPanel UX improvements: inline reject confirmation (keyboard/focus), immediate close without confirmation, and auto-open compare after revision save', async () => {
  const me = {
    user: { id: 'u-1', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14,
    capabilities: { Deal: { read: true, update: true }, NoteDocument: { read: true, create: true, update: true, archive: true } },
    dealUpdateFields: ['next_step', 'next_step_due_date'],
  };
  const deal = {
    id: 'deal-ux-1', name: 'UX商談', account_id: 'acc-1', account_name: '取引先UX',
    owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 100000,
    close_date: '2027-03-31', next_step: '今の次の一手', next_step_due_date: '2027-01-10',
    is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-01T00:00:00Z',
    last_contact_at: '2026-12-01T00:00:00Z', version: 1, primary_contact_id: null,
    lost_reason: '', management_note: undefined, custom: {}, is_open: true, is_stalled: true, is_overdue: false, quiet_days: 20, events: [],
  };
  const baseDraft = {
    id: 'draft-ux-open', dealId: deal.id, dealName: deal.name, accountName: deal.account_name,
    effectKind: 'deal.update', originKind: 'agent', status: 'open', decisionReasonCode: null,
    aiWorkerId: 'w-1', aiWorkerName: '朝礼AI担当', baseVersion: 1,
    fieldNames: ['next_step'], baseValues: { next_step: '今の次の一手' },
    proposedValues: { next_step: '提案の次の一手' },
    evidenceVisible: true, evidenceRefs: [], evidenceReadAt: '2026-12-30T00:00:00Z',
    fieldRestricted: false, premiseChanged: false, derivedFromId: null, humanEditedFields: [],
    expiresAt: '2027-01-06T00:00:00Z', createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z',
    payloadPurgedAt: null, isExpired: false,
  };
  const closeOnlyDraft = {
    ...baseDraft,
    id: 'draft-ux-close-only',
    premiseChanged: true,
    proposedValues: { next_step: '前提変更の下書き' },
  };
  let drafts = [baseDraft, closeOnlyDraft];
  const rejectCalls: string[] = [];
  const applyCalls: Array<{ id: string; key: string }> = [];

  handler = (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/custom-fields?')) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}`) return jsonResponse(200, deal);
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, [deal]);
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/checklist`) return jsonResponse(200, { dealId: deal.id, stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/contact-roles`) return jsonResponse(200, []);
    if (method === 'GET' && path === `/api/deals/${deal.id}/team`) return jsonResponse(200, { members: [] });
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    if (method === 'GET' && path === `/api/deals/${deal.id}/proposals`) return jsonResponse(200, { dealId: deal.id, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, proposals: [] });
    if (method === 'GET' && path === `/api/deals/${deal.id}/agent-drafts`) {
      return jsonResponse(200, { dealId: deal.id, dealName: deal.name, accountName: deal.account_name, version: deal.version, currentValues: { next_step: deal.next_step, next_step_due_date: deal.next_step_due_date }, canRevise: true, canApply: true, blockReason: null, drafts });
    }
    if (method === 'POST' && path.startsWith('/api/proposals/') && path.endsWith('/revision')) {
      const revised = { ...baseDraft, id: 'draft-ux-revised', proposedValues: body.proposedValues, derivedFromId: baseDraft.id, humanEditedFields: ['next_step'] };
      drafts = [{ ...baseDraft, status: 'superseded' }, revised, closeOnlyDraft];
      return jsonResponse(201, { proposal: revised, supersededProposalId: baseDraft.id });
    }
    if (method === 'POST' && path.startsWith('/api/proposals/') && path.endsWith('/reject')) {
      const id = path.split('/')[3]!;
      rejectCalls.push(id);
      drafts = drafts.map((x) => (x.id === id ? { ...x, status: x.premiseChanged ? 'conflict' : 'rejected' } : x));
      return jsonResponse(200, { proposal: drafts.find((x) => x.id === id), outcome: id === closeOnlyDraft.id ? 'conflict' : 'rejected' });
    }
    if (method === 'POST' && path.startsWith('/api/proposals/') && path.endsWith('/apply')) {
      const id = path.split('/')[3]!;
      applyCalls.push({ id, key: body.idempotencyKey });
      drafts = drafts.map((x) => (x.id === id ? { ...x, status: 'applied' } : x));
      return jsonResponse(200, { proposal: drafts.find((x) => x.id === id) });
    }
    if (method === 'GET' && path === `/api/deals/${deal.id}/timeline/context`) return jsonResponse(200, { viewerKey: 'u-1', capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 }, scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } } });
    if (method === 'GET' && path.startsWith(`/api/deals/${deal.id}/timeline`)) return jsonResponse(200, { scope: { tenantId: 't1', subject: { type: 'deal', id: deal.id } }, viewId: 'tv_ux', accessVersion: 'av_ux', entries: [], nextCursor: null, capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 } });
    return jsonResponse(404, { error: 'not found' });
  };

  const inst = await mount(DealDrawer, { id: deal.id, me, rev: 0, onClose() {}, changed() {}, say() {} });
  try {
    await flush(60);

    // 1. 「閉じる」(no 14-day cooldown) skips confirmation and calls reject API immediately.
    const closeOnlyBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '閉じる' && b.closest('li')?.textContent?.includes('前提変更の下書き')) as HTMLButtonElement;
    assert.ok(closeOnlyBtn, 'close-only draft shows 閉じる button');
    await act(async () => { closeOnlyBtn.click(); });
    await flush(40);
    assert.deepEqual(rejectCalls, ['draft-ux-close-only'], 'close-only skips confirmation');
    assert.equal(dom.window.document.querySelector('[role="region"][aria-label="却下の確認"]'), null);

    // 2. 「却下する」opens inline confirmation mentioning 14 days and new customer contact; initial focus on キャンセル.
    const rejectBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '却下する') as HTMLButtonElement;
    assert.ok(rejectBtn);
    await act(async () => { rejectBtn.click(); });
    await flush(25);
    const rejRegion = dom.window.document.querySelector('[role="region"][aria-label="却下の確認"]') as HTMLElement;
    assert.ok(rejRegion, 'inline reject confirmation must appear');
    assert.ok(rejRegion.textContent?.includes('14日たつか新しい顧客接触があるまで届きません'), 'cooldown explanation must be shown');
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), 'キャンセル', 'initial focus moves to safe Cancel button');
    assert.deepEqual(rejectCalls, ['draft-ux-close-only'], 'reject API must NOT be called before confirming');

    // Escape closes inline reject confirmation and returns focus to 「却下する」.
    await act(async () => {
      rejRegion.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await flush(25);
    assert.equal(dom.window.document.querySelector('[role="region"][aria-label="却下の確認"]'), null);
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), '却下する', 'Escape restores focus to 却下する');

    // Reopen and cancel with button click -> focus returns to 「却下する」.
    const rejectBtnAgain = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '却下する') as HTMLButtonElement;
    await act(async () => { rejectBtnAgain.click(); });
    await flush(25);
    const rejCancel = [...dom.window.document.querySelectorAll('[role="region"][aria-label="却下の確認"] button')].find((b) => b.textContent?.trim() === 'キャンセル') as HTMLButtonElement;
    await act(async () => { rejCancel.click(); });
    await flush(25);
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), '却下する', 'Cancel restores focus to 却下する');

    // 3. Revision save opens compare view automatically with saved value; Cancel/Escape shows unsaved notice and focuses 「確定する」.
    const editBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('修正する')) as HTMLButtonElement;
    await act(async () => { editBtn.click(); });
    await flush(25);
    const revForm = [...dom.window.document.querySelectorAll('form')].find((f) => f.textContent?.includes('AI担当者の下書きを修正')) as HTMLFormElement;
    const saveRevBtn = [...revForm.querySelectorAll('button')].find((b) => b.textContent?.includes('修正を保存')) as HTMLButtonElement;
    await act(async () => { saveRevBtn.click(); });
    await flush(50);

    const compareRegion = dom.window.document.querySelector('[role="region"][aria-label="確定前の最終確認"]') as HTMLElement;
    assert.ok(compareRegion, 'compare view opens automatically after revision save');
    assert.equal(applyCalls.length, 0, 'revision save must NOT auto-apply');
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), 'キャンセル', 'initial focus in compare view moves to Cancel');

    // Escape closes compare view, displays exact notice, and focuses 「確定する」.
    await act(async () => {
      compareRegion.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await flush(25);
    assert.equal(dom.window.document.querySelector('[role="region"][aria-label="確定前の最終確認"]'), null);
    assert.ok(dom.window.document.body.textContent?.includes('修正は保存済みです。商談にはまだ反映されていません。'), 'unsaved notice must be shown after dismissing compare view');
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), '確定する', 'Escape restores focus to 確定する');

    // 4. Explicit confirm + apply calls apply API once.
    const applyOpenBtn = dom.window.document.activeElement as HTMLButtonElement;
    await act(async () => { applyOpenBtn.click(); });
    await flush(25);
    const applyExecBtn = [...dom.window.document.querySelectorAll('[role="region"][aria-label="確定前の最終確認"] button')].find((b) => b.textContent?.includes('この内容で確定する')) as HTMLButtonElement;
    await act(async () => { applyExecBtn.click(); });
    await flush(40);
    assert.equal(applyCalls.length, 1);
    assert.equal(applyCalls[0]?.id, 'draft-ux-revised');
  } finally {
    await act(async () => { inst.root.unmount(); });
    inst.container.remove();
  }
});
