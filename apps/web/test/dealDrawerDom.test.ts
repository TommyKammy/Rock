import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let vite: ViteDevServer; let React: any; let act: any; let createRoot: any; let DealDrawer: any; let dom: JSDOM;
let handler: (method: string, path: string, body: any) => any;
type Scenario = { contacts?: any[]; defs?: any[]; contactsDelay?: Promise<void>; defsDelay?: Promise<void>; deal?: any; proposals?: any[]; currentNextStep?: string; applyResponse?: any; applyDeferred?: { promise: Promise<any>; resolve: (v: any) => void }; patchBodies: any[]; dealGetCount: number };
let scenario: Scenario;

const baseDeal = (over: Record<string, any> = {}) => ({
  id: 'deal-1', name: '合成商談', account_id: 'acc-1', account_name: '合成取引先', owner_id: 'u-1', owner_name: '青木 陽', stage: 'discovery', amount: 1000000,
  close_date: '2027-01-31', next_step: '現在の次の一手', next_step_due_date: null, is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00.000Z', touched_at: '2026-12-25T00:00:00.000Z', last_contact_at: null,
  version: 3, primary_contact_id: 'contact-1', lost_reason: '', management_note: '', custom: { industry: '製造業' }, is_open: true, is_stalled: false, is_overdue: false, quiet_days: 1, events: [], ...over,
});
const openProposal = (over: Record<string, any> = {}) => ({
  id: 'prop-1', dealId: 'deal-1', effectKind: 'deal.update', originKind: 'rule', status: 'open', decisionReasonCode: null, baseVersion: 3, fieldNames: ['next_step'],
  baseValues: { next_step: '生成時の次の一手' }, proposedValues: { next_step: '提案後の次の一手' }, reasons: ['テスト理由'], derivedFromId: null, humanEditedFields: [],
  expiresAt: '2027-01-01T00:00:00.000Z', createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', payloadPurgedAt: null, isExpired: false, ...over,
});

const jsonResponse = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const deferred = () => { let resolve!: (v?: any) => void; const promise = new Promise<any>((r) => { resolve = r; }); return { promise, resolve }; };
const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
const setNativeValue = (el: any, value: string) => { const proto = el instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : el instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
const buttons = (text: string) => [...dom.window.document.querySelectorAll('button')].filter((b: any) => b.textContent?.includes(text));

function freshScenario(over: Partial<Scenario> = {}) {
  const contacts = over.contacts ?? [{ id: 'contact-1', name: '佐藤 太郎', title: '部長', department: '購買', email: 'sato@example.test', phone: '' }];
  const defs = over.defs ?? [{ id: 'def-1', object_type: 'deal', key: 'industry', label: '業種', type: 'text', options: [], required: false, active: true, sort: 1, revision: 1 }];
  scenario = { contacts, defs, contactsDelay: over.contactsDelay, defsDelay: over.defsDelay, deal: over.deal ?? baseDeal(), proposals: over.proposals ?? [openProposal()], currentNextStep: over.currentNextStep ?? '現在の次の一手', applyResponse: over.applyResponse, applyDeferred: over.applyDeferred, patchBodies: [], dealGetCount: 0 };
  handler = (method, path, body) => {
    if (path === '/api/deals/deal-1' && method === 'GET') { scenario.dealGetCount += 1; return jsonResponse(200, { ...scenario.deal!, events: [] }); }
    if (path.startsWith('/api/contacts?')) return (scenario.contactsDelay ? scenario.contactsDelay.then(() => jsonResponse(200, scenario.contacts)) : jsonResponse(200, scenario.contacts));
    if (path === '/api/custom-fields?objectType=deal') return (scenario.defsDelay ? scenario.defsDelay.then(() => jsonResponse(200, scenario.defs)) : jsonResponse(200, scenario.defs));
    if (path === '/api/proposals/availability') return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, stage: 'preview-only', maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    if (path === '/api/deals/deal-1/proposals' && method === 'GET') return jsonResponse(200, { dealId: 'deal-1', version: scenario.deal!.version, currentValues: { next_step: scenario.currentNextStep!, next_step_due_date: null }, proposals: scenario.proposals });
    if (path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (path === '/api/deals/deal-1' && method === 'PATCH') { scenario.patchBodies.push(body); const next = { ...scenario.deal!, ...(body.nextStep !== undefined ? { next_step: body.nextStep } : {}), version: scenario.deal!.version + 1 }; scenario.deal = next; return jsonResponse(200, { ...next, events: [] }); }
    if (path === '/api/proposals/prop-1/apply' && method === 'POST') {
      if (scenario.applyDeferred) return scenario.applyDeferred.promise.then(() => scenario.applyResponse ?? jsonResponse(200, { applied: true }));
      return scenario.applyResponse ?? jsonResponse(200, { applied: true });
    }
    return jsonResponse(404, { error: 'not found in DOM test: ' + method + ' ' + path });
  };
}

async function mountDrawer() {
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const me = { user: { id: 'u-1', name: '青木 陽', role: '担当者' }, team: [], isManager: false, isAdmin: false, stallDays: 7, capabilities: {} };
  await act(async () => { root.render(React.createElement(DealDrawer, { id: 'deal-1', me, onClose: () => {}, changed: () => {}, say: () => {} })); });
  await flush(20);
  return { root, container };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/' });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
    try { Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true }); } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  if (w.HTMLDialogElement) { w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (input: any, init: any = {}) => { const method = String(init.method ?? 'GET').toUpperCase(); const url = new URL(String(input), 'http://127.0.0.1:8790'); let body: any; if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } } const out = await handler(method, url.pathname + url.search, body); if (out && typeof out.then === 'function') return out; return out; };
  React = await import('react'); act = React.act; const rd = await import('react-dom/client'); createRoot = rd.createRoot;
  vite = await createServer({ configFile: false, root: ROOT, plugins: [react()], resolve: { alias: { '@': resolve(ROOT, 'src') } }, server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
  const mod = await vite.ssrLoadModule('/src/views/DealDrawer.tsx'); DealDrawer = mod.DealDrawer;
});
after(async () => { await vite?.close(); dom?.window.close(); });

test('N1 DOM: a deal with a primary contact and custom value is NOT dirty after async contacts/defs load, and only nextStep is sent on save', async () => {
  const contactsD = deferred(); const defsD = deferred();
  freshScenario({ contactsDelay: contactsD.promise, defsDelay: defsD.promise });
  const { root, container } = await mountDrawer();
  // Contacts and custom definitions have not arrived yet: the uncontrolled form must not mount with incomplete choices/inputs.
  assert.equal(container.querySelector('select[name="primaryContactId"]'), null, 'form is deferred until contacts and custom field definitions are both ready');
  contactsD.resolve(); await flush();
  assert.equal(container.querySelector('select[name="primaryContactId"]'), null, 'still waiting for custom field definitions');
  defsD.resolve(); await flush(30);
  const contactSelect = container.querySelector('select[name="primaryContactId"]') as any; const customInput = container.querySelector('input[name="custom:industry"]') as any;
  assert.ok(contactSelect, 'primary contact select is mounted'); assert.ok(customInput, 'custom field input is mounted');
  assert.equal(contactSelect.value, 'contact-1', 'existing primary contact is selected, not 未設定');
  assert.equal(customInput.value, '製造業', 'existing custom value is populated');
  const apply = buttons('適用').find((b: any) => b.textContent?.trim() === '適用'); assert.ok(apply, 'apply button exists');
  assert.equal(apply.disabled, false, 'unmodified deal must not be misclassified as unsaved; title=' + apply.getAttribute('title'));
  const nextInput = container.querySelector('input[name="nextStep"]') as any;
  await act(async () => { setNativeValue(nextInput, '更新後の次の一手'); });
  await act(async () => { (container.querySelector('form[novalidate]') as any).requestSubmit(); });
  await flush(20);
  assert.equal(scenario.patchBodies.length, 1);
  assert.deepEqual(scenario.patchBodies[0], { version: 3, nextStep: '更新後の次の一手' }, 'nextStep-only save must not send primaryContactId or custom values');
  await act(async () => { root.unmount(); });
});

test('N1 DOM: a primary contact absent from the candidate list stays selected and is not sent on unrelated save', async () => {
  freshScenario({ contacts: [], defs: [] });
  const { root, container } = await mountDrawer(); await flush(30);
  const select = container.querySelector('select[name="primaryContactId"]') as any; assert.ok(select);
  assert.equal(select.value, 'contact-1', 'current primary contact is kept even when not in candidate list');
  const apply = buttons('適用').find((b: any) => b.textContent?.trim() === '適用'); assert.equal(apply.disabled, false);
  const nextInput = container.querySelector('input[name="nextStep"]') as any;
  await act(async () => { setNativeValue(nextInput, '主担当者を消さない更新'); });
  await act(async () => { (container.querySelector('form[novalidate]') as any).requestSubmit(); });
  await flush(20);
  assert.deepEqual(scenario.patchBodies[0], { version: 3, nextStep: '主担当者を消さない更新' });
  await act(async () => { root.unmount(); });
});

test('N7 DOM: confirmation table shows live current value, generation-time baseline and proposed value separately; task proposals show 新規タスク', async () => {
  freshScenario({ currentNextStep: '現在のライブ値' });
  const { root, container } = await mountDrawer(); await flush(30);
  const apply = buttons('適用').find((b: any) => b.textContent?.trim() === '適用');
  await act(async () => { apply.click(); }); await flush();
  const dialog = container.querySelector('[role="alertdialog"]') as any; assert.ok(dialog, 'confirmation dialog opens');
  const headers = [...dialog.querySelectorAll('thead th')].map((th: any) => th.textContent);
  assert.deepEqual(headers, ['項目', '現在値', '生成時の値', '提案値']);
  const cells = [...dialog.querySelectorAll('tbody td')].map((td: any) => td.textContent);
  assert.deepEqual(cells, ['現在のライブ値', '生成時の次の一手', '提案後の次の一手']);
  assert.match(dialog.textContent, /内容を確認し、自分の操作として商談（またはタスク）に反映します。操作者と日時は記録されます。/);
  await act(async () => { root.unmount(); });

  freshScenario({ proposals: [openProposal({ effectKind: 'task.create', baseValues: {}, proposedValues: { title: '新しいタスク', kind: 'todo', priority: 'normal' }, fieldNames: ['title', 'kind', 'priority'] })] });
  const second = await mountDrawer(); await flush(30);
  const apply2 = buttons('適用').find((b: any) => b.textContent?.trim() === '適用'); await act(async () => { apply2.click(); }); await flush();
  const dialog2 = second.container.querySelector('[role="alertdialog"]') as any; assert.ok(dialog2);
  const firstRow = [...dialog2.querySelectorAll('tbody tr')][0];
  const rowCells = [...firstRow.querySelectorAll('th,td')].map((c: any) => c.textContent);
  assert.deepEqual(rowCells, ['タスク名', '（新規タスク）', '（新規タスク）', '新しいタスク']);
  await act(async () => { second.root.unmount(); });
});

test('N5/N6 DOM: parent form is disabled while apply is in flight; PROPOSAL_ALREADY_APPLIED refreshes the parent deal', async () => {
  const d = deferred();
  freshScenario({ applyDeferred: d, applyResponse: jsonResponse(409, { error: 'すでに適用済みです。', code: 'PROPOSAL_ALREADY_APPLIED' }), deal: baseDeal({ next_step: '適用前の古い次の一手' }) });
  const { root, container } = await mountDrawer(); await flush(30);
  const apply = buttons('適用').find((b: any) => b.textContent?.trim() === '適用');
  await act(async () => { apply.click(); }); await flush();
  const confirm = buttons('この内容で適用する')[0]; assert.ok(confirm);
  await act(async () => { confirm.click(); }); await flush(10);
  const nextInput = container.querySelector('input[name="nextStep"]') as any; assert.equal(nextInput.closest('fieldset')?.disabled, true, 'parent fields are disabled while apply request is in flight'); assert.equal(nextInput.matches(':disabled'), true);
  // Simulate the server already having applied the earlier request (the parent GET now returns the new value).
  scenario.deal = baseDeal({ version: 4, next_step: '既に適用済みの値' }); const getsBefore = scenario.dealGetCount;
  d.resolve(); await flush(60);
  assert.ok(scenario.dealGetCount > getsBefore, 'N6: PROPOSAL_ALREADY_APPLIED triggers a parent deal refresh');
  const refreshedInput = container.querySelector('input[name="nextStep"]') as any; assert.equal(refreshedInput.closest('fieldset')?.disabled, false);
  assert.equal(refreshedInput.value, '既に適用済みの値', 'parent form now reflects the applied deal (version 4)');
  await act(async () => { root.unmount(); });
});
