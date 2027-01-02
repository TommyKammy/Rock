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
let RelationMapPanel: any;
let AccountDrawer: any;
let DealDrawer: any;
let ContactRolesPanel: any;
let SendEmailModal: any;
let docFromPlainText: any;
let buildRelationMapLayout: any;
let visibleDescendantIds: any;
let NODE_WIDTH: number;
let NODE_HEIGHT: number;

function deferred<T>() {
  let resolveFn!: (v: T) => void;
  let rejectFn!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

let fetchHandler: (method: string, path: string, body: any, init: any) => Promise<any>;
const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => 'application/json' },
  text: async () => JSON.stringify(body),
  json: async () => body,
});
const flush = async (ms = 35) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
};
function setNativeValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto = el.tagName === 'SELECT'
    ? dom.window.HTMLSelectElement.prototype
    : el.tagName === 'TEXTAREA'
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  if (el.tagName !== 'SELECT') el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}
const activePanel = (host: HTMLElement): HTMLElement => (
  (host.querySelector('[role="tabpanel"]:not([hidden])') as HTMLElement | null) ?? host
);
const clickByText = async (scope: HTMLElement, text: string, exact = true) => {
  const btn = [...scope.querySelectorAll('button')].find((b) => (exact ? b.textContent?.trim() === text : b.textContent?.includes(text)));
  assert.ok(btn, `button not found: ${text}`);
  await act(async () => { btn.click(); });
  await flush();
};
const findByAriaIncludes = (scope: HTMLElement, fragment: string) => (
  [...scope.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '').includes(fragment)) as HTMLButtonElement | undefined
);
const clickByAria = async (scope: HTMLElement, label: string) => {
  const btn = scope.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
  assert.ok(btn, `button with aria-label not found: ${label}`);
  await act(async () => { btn.click(); });
  await flush();
};

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/', pretendToBeVisual: true });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ShadowRoot', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'AbortController', 'AbortSignal', 'DOMException', 'FormData', 'File', 'Blob', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
    try { Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true }); } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  if (w.HTMLDialogElement) {
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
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
  const layoutMod = await vite.ssrLoadModule('/src/lib/relationMapLayout.ts');
  buildRelationMapLayout = layoutMod.buildRelationMapLayout;
  visibleDescendantIds = layoutMod.visibleDescendantIds;
  NODE_WIDTH = layoutMod.NODE_WIDTH;
  NODE_HEIGHT = layoutMod.NODE_HEIGHT;
  RelationMapPanel = (await vite.ssrLoadModule('/src/ui/RelationMapPanel.tsx')).RelationMapPanel;
  AccountDrawer = (await vite.ssrLoadModule('/src/views/AccountDrawer.tsx')).AccountDrawer;
  DealDrawer = (await vite.ssrLoadModule('/src/views/DealDrawer.tsx')).DealDrawer;
  ContactRolesPanel = (await vite.ssrLoadModule('/src/ui/ContactRolesPanel.tsx')).ContactRolesPanel;
  SendEmailModal = (await vite.ssrLoadModule('/src/ui/SendEmailModal.tsx')).SendEmailModal;
  docFromPlainText = (await vite.ssrLoadModule('/src/lib/nobitaPlainText.ts')).docFromPlainText;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

const baseMe = () => ({
  user: { id: 'u1', name: '青木 陽', role: 'マネージャー' },
  team: [{ id: 'u1', name: '青木 陽', role: 'マネージャー' }],
  isManager: true,
  isAdmin: false,
  stallDays: 7,
  capabilities: {},
});

const sampleContacts = () => [
  { id: 'c-root', name: '高橋 誠', ownerId: 'u1', version: 1, anonymized: false, title: '取締役', department: '経営企画', reportsToContactId: null, reportsToStatus: 'none' },
  { id: 'c-mgr', name: '佐藤 健', ownerId: 'u1', version: 2, anonymized: false, title: '部長', department: '購買', reportsToContactId: 'c-root', reportsToStatus: 'active' },
  { id: 'c-staff', name: '鈴木 花', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '情報システム', reportsToContactId: 'c-arch', reportsToStatus: 'archived', archivedManager: { id: 'c-arch', name: '旧部長' } },
  { id: 'c-anon', name: '匿名化済み担当者', ownerId: 'u1', version: 3, anonymized: true, reportsToContactId: null, reportsToStatus: 'none' },
];

const mockDealDetail = (overrides: Record<string, unknown> = {}) => ({
  id: 'd1', name: '合成商談', account_id: 'a1', account_name: '合成商社', owner_id: 'u1', owner_name: '青木 陽',
  stage: 'discovery', amount: 1000000, close_date: '2027-06-30', next_step: '元の次の一手', next_step_due_date: null,
  is_next_step_overdue: false, stage_since: '2026-12-01T00:00:00Z', touched_at: '2026-12-25T00:00:00Z', last_contact_at: null,
  version: 1, primary_contact_id: null, lost_reason: '', management_note: '', custom: {}, is_open: true, is_stalled: false, is_overdue: false, quiet_days: 1, events: [],
  ...overrides,
});

const accountBody = (overrides: Record<string, unknown> = {}) => ({
  id: 'a1', name: '合成商社', industry: 'IT', website: '', phone: '', address: '', description: '',
  owner_id: 'u1', owner_name: '青木 陽', version: 1, can_edit: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  contacts: [], open_count: 1, open_amount: 1000000, stalled_count: 0,
  ...overrides,
});

const assertNoOverlap2D = (nodes: Array<{ key: string; x: number; y: number }>) => {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i];
      const b = nodes[j];
      const overlaps = a.x < b.x + NODE_WIDTH && a.x + NODE_WIDTH > b.x && a.y < b.y + NODE_HEIGHT && a.y + NODE_HEIGHT > b.y;
      assert.equal(overlaps, false, `nodes overlap: ${a.key} and ${b.key}`);
    }
  }
};

const mount = async (node: any) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(node); });
  await flush();
  return {
    host,
    root,
    rerender: async (next: any) => { await act(async () => { root.render(next); }); await flush(); },
    unmount: async () => { await act(async () => { root.unmount(); }); host.remove(); },
  };
};

const dealBaseRoutes = (overrides: {
  deal?: () => Promise<any>;
  contacts?: () => Promise<any>;
  defs?: () => Promise<any>;
  roles?: () => Promise<any>;
  map?: () => Promise<any>;
  patchDeal?: (body: any) => Promise<any>;
  postRole?: (body: any) => Promise<any>;
} = {}) => async (method: string, path: string, body: any) => {
  if (method === 'GET' && path === '/api/deals/d1') return overrides.deal ? overrides.deal() : jsonResponse(200, mockDealDetail());
  if (method === 'GET' && path.startsWith('/api/contacts?')) return overrides.contacts ? overrides.contacts() : jsonResponse(200, []);
  if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return overrides.defs ? overrides.defs() : jsonResponse(200, []);
  if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
  if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
  if (method === 'GET' && path === '/api/deals/d1/contacts') return overrides.roles ? overrides.roles() : jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
  if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
  if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
  if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
  if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
  if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
  if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
  if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
  if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
  if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
  if (method === 'GET' && path === '/api/deals/d1/relation-map') {
    return overrides.map ? overrides.map() : jsonResponse(200, {
      account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
      contacts: sampleContacts(), deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
      selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
      inAccountRoles: [], externalRoles: [],
    });
  }
  if (method === 'PATCH' && path === '/api/deals/d1' && overrides.patchDeal) return overrides.patchDeal(body);
  if (method === 'POST' && path === '/api/deals/d1/contacts' && overrides.postRole) return overrides.postRole(body);
  return jsonResponse(404, { error: `unexpected ${method} ${path}` });
};

test('buildRelationMapLayout asserts exact node IDs, archived manager count, exact edges, 2D non-overlap, cycles, and flat mode', () => {
  const run1 = buildRelationMapLayout(sampleContacts(), true);
  const run2 = buildRelationMapLayout(sampleContacts(), true);
  assert.deepEqual(run1.nodes, run2.nodes);
  assert.deepEqual(run1.edges, run2.edges);
  assertNoOverlap2D(run1.nodes);
  assert.deepEqual(run1.nodes.map((n: any) => n.key).sort(), ['archived:c-arch', 'c-anon', 'c-mgr', 'c-root', 'c-staff']);
  assert.equal(run1.nodes.filter((n: any) => n.kind === 'archived_manager').length, 1);
  assert.deepEqual(run1.edges.map((e: any) => e.key).sort(), ['archived:c-arch->c-staff', 'c-root->c-mgr']);

  const cyclic = [
    { id: 'a', name: 'A', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: 'b', reportsToStatus: 'active' },
    { id: 'b', name: 'B', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: 'a', reportsToStatus: 'active' },
  ];
  const cyc = buildRelationMapLayout(cyclic, true);
  assert.deepEqual(cyc.nodes.map((n: any) => n.key).sort(), ['a', 'b']);
  assertNoOverlap2D(cyc.nodes);

  const flat = buildRelationMapLayout(sampleContacts(), false);
  assert.equal(flat.edges.length, 0);
  assert.deepEqual(flat.nodes.map((n: any) => n.key).sort(), ['c-anon', 'c-mgr', 'c-root', 'c-staff']);
  assertNoOverlap2D(flat.nodes);

  const blocked = visibleDescendantIds(sampleContacts(), 'c-root');
  assert.deepEqual([...blocked].sort(), ['c-mgr', 'c-root']);
});

test('R5-P1-01 & R5-P1-02: mutual 403 does not loop; Roles 422 hides Map immediately while GET pending; Map anon hides Roles immediately', async () => {
  let mapGets = 0;
  let rolesGets = 0;
  let failBoth403 = false;
  let postRoleMode: '422' | '403' = '422';
  const pendingMap = deferred<any>();
  const pendingRoles = deferred<any>();
  let holdMap = false;
  let holdRoles = false;
  let rolesEmpty = false;

  const mapResponse = () => jsonResponse(200, {
    account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
    contacts: sampleContacts(), deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
    selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
    inAccountRoles: [], externalRoles: [],
  });

  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c-staff', name: '鈴木 花', title: '課長', department: '情シス', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rolesGets += 1;
      if (failBoth403) return jsonResponse(403, { error: '権限なし' });
      if (holdRoles) return pendingRoles.promise;
      if (rolesEmpty) return jsonResponse(200, { items: [], contactRolesToken: 'tok-2' });
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c-staff', contactName: '鈴木 花', contactTitle: '課長', role: 'champion', isPrimary: false, note: '旧ロール秘密メモ' }],
        contactRolesToken: 'tok-1',
      });
    },
    map: async () => {
      mapGets += 1;
      if (failBoth403) return jsonResponse(403, { error: '権限なし' });
      if (holdMap) return pendingMap.promise;
      return mapResponse();
    },
    postRole: async () => {
      if (postRoleMode === '403') return jsonResponse(403, { error: '権限なし' });
      return jsonResponse(422, { error: '匿名化済み', code: 'CONTACT_ANONYMIZED' });
    },
  });

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    // (a) Open map tab -> initial map GET contains c-anon (triggers immediate Roles invalidation!)
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    holdRoles = true;
    await act(async () => { tabs[1].click(); });
    await flush();
    // While Roles GET is pending, old role MUST already be hidden (R5-P1-02)
    await act(async () => { tabs[0].click(); });
    await flush(10);
    assert.equal(activePanel(m.host).textContent?.includes('旧ロール秘密メモ'), false, 'Roles hidden immediately while refetching');
    await act(async () => { pendingRoles.resolve(jsonResponse(200, { items: [], contactRolesToken: 'tok-2' })); });
    await flush();

    // (b) Roles 422 CONTACT_ANONYMIZED must hide Map immediately while Map refetch GET is pending (R5-P1-02)
    holdRoles = false;
    rolesEmpty = true;
    holdMap = true;
    postRoleMode = '422';
    const roleSelect = activePanel(m.host).querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement;
    assert.ok(roleSelect, 'role select available after roles reload');
    await act(async () => { setNativeValue(roleSelect, 'c-staff'); });
    await clickByText(activePanel(m.host), '登録');
    await act(async () => { tabs[1].click(); });
    await flush(10);
    assert.equal(Boolean(activePanel(m.host).querySelector('svg[role="img"]')), false, 'map hidden immediately while refetching');
    await act(async () => { pendingMap.resolve(mapResponse()); });
    await flush();
    assert.equal(Boolean(activePanel(m.host).querySelector('svg[role="img"]')), true, 'map restored after refetch succeeds');

    // (c) Simulate permanent 403 on BOTH Map & Roles triggered by Roles POST 403 -> must terminate (no infinite loop! R5-P1-01)
    await act(async () => { tabs[0].click(); });
    await flush();
    failBoth403 = true;
    postRoleMode = '403';
    holdMap = false;
    holdRoles = false;
    mapGets = 0;
    rolesGets = 0;
    const roleSelectFor403 = activePanel(m.host).querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement;
    assert.ok(roleSelectFor403, 'role select available before 403 test');
    await act(async () => { setNativeValue(roleSelectFor403, 'c-staff'); });
    await clickByText(activePanel(m.host), '登録');
    await flush(120);
    assert.ok(mapGets >= 1 && mapGets <= 2, `mapGets must stop (got ${mapGets})`);
    assert.ok(rolesGets >= 1 && rolesGets <= 2, `rolesGets must stop (got ${rolesGets})`);
    await act(async () => { tabs[1].click(); });
    await flush();
    assert.equal(Boolean(activePanel(m.host).querySelector('svg[role="img"]')), false, 'map diagram hidden after 403');
  } finally {
    await m.unmount();
  }
});

test('R5-P1-03 & R5-P2-01: slow fetchAux does NOT overwrite newer refreshContactsOnly, and stage change preserves unsaved primaryContactId', async () => {
  const slowDefs = deferred<any>();
  const freshContacts = deferred<any>();
  let contactsCall = 0;
  let stagePatchBody: any = null;
  let firstPatchBody: any = null;
  let patchCount = 0;
  let conflictNextPatch = false;
  let holdDefsOnReload = false;

  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/d1') {
      return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    }
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '主担当A', title: '部長', department: '営業', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '新主担当B', title: '課長', department: '購買', email: '', phone: '', anonymized: false },
        ]);
      }
      if (contactsCall === 2) {
        // Reload fetchAux contacts returns old c1
        return jsonResponse(200, [{ id: 'c1', name: '匿名化前旧名', title: '部長', department: '営業', email: '', phone: '', anonymized: false }]);
      }
      return freshContacts.promise;
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') {
      if (holdDefsOnReload) return slowDefs.promise;
      return jsonResponse(200, []);
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c2', name: '新主担当B', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') {
      if (conflictNextPatch) {
        conflictNextPatch = false;
        return jsonResponse(409, { error: 'version conflict' });
      }
      patchCount += 1;
      if (patchCount === 1) stagePatchBody = body;
      else firstPatchBody = body;
      return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', stage: body.stage ?? 'discovery', version: patchCount + 1 }));
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const detail = activePanel(m.host);
    // R5-P2-01: change primaryContactId to c2, then click stage button -> c2 MUST stay selected!
    await act(async () => { setNativeValue(detail.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    const proposalStageBtn = [...detail.querySelectorAll('[role="group"][aria-label="ステージ"] button')].find((b) => b.textContent?.trim() === '提案') as HTMLButtonElement;
    await act(async () => { proposalStageBtn.click(); });
    await flush();
    assert.equal(stagePatchBody?.stage, 'proposal');
    assert.equal((detail.querySelector('select[name="primaryContactId"]') as HTMLSelectElement).value, 'c2', 'stage change must preserve unsaved primaryContactId');

    // Trigger 409 -> 読み直す so load() calls fetchAux() (contactsCall=2 returning old c1, defs held on slowDefs)
    conflictNextPatch = true;
    await act(async () => { setNativeValue(detail.querySelector('input[name="name"]') as HTMLInputElement, 'テスト商談'); });
    await clickByText(detail, '変更を保存');
    holdDefsOnReload = true;
    await clickByText(m.host, '読み直す');

    // While slowDefs is still pending, open map tab (initial GET misses c1 -> calls refreshContactsOnly with contactsCall=3)
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(10);
    await act(async () => {
      freshContacts.resolve(jsonResponse(200, [{ id: 'c2', name: '最新担当者B', title: '課長', department: '購買', email: '', phone: '', anonymized: false }]));
    });
    await flush();
    await act(async () => { slowDefs.resolve(jsonResponse(200, [])); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    const opts = [...detail.querySelectorAll('select[name="primaryContactId"] option')].map((o) => o.textContent);
    assert.equal(opts.some((t) => t?.includes('最新担当者B')), true, 'newer refreshContactsOnly result must remain visible');
    assert.equal(opts.some((t) => t?.includes('匿名化前旧名')), false, 'slow fetchAux must not overwrite newer refreshContactsOnly');

    // Edit name and verify PATCH does not leak unexpected primaryContactId
    await act(async () => { setNativeValue(detail.querySelector('input[name="name"]') as HTMLInputElement, '名前更新'); });
    await clickByText(detail, '変更を保存');
    assert.equal(firstPatchBody?.name, '名前更新');
    assert.equal('primaryContactId' in (firstPatchBody ?? {}), false, 'unrelated name save must not send primaryContactId');
  } finally {
    await m.unmount();
  }
});

test('R5-P1-04: AccountDrawer pins account version snapshot for AccountForm across background refreshes', async () => {
  let version = 1;
  let patchVersionSeen = 0;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/accounts/a1') return jsonResponse(200, accountBody({ version }));
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/custom-fields?objectType=account') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/accounts/a1/hierarchy') {
      return jsonResponse(200, { account: { id: 'a1', name: '合成商社', industry: 'IT', parentAccountId: null }, parent: null, children: [], rollup: { descendantCount: 0, openCount: 1, openAmount: 1000000, wonCount: 0, wonAmount: 0 } });
    }
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts') return jsonResponse(200, []);
    if (method === 'PATCH' && path === '/api/accounts/a1') {
      patchVersionSeen = body.version;
      return jsonResponse(409, { error: 'version conflict' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 0, open: () => {}, onClose: () => {}, me: baseMe() }));
  try {
    await clickByText(m.host, '編集');
    // Background refresh updates server version -> 2 while AccountForm is open
    version = 2;
    await m.rerender(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 1, open: () => {}, onClose: () => {}, me: baseMe() }));
    const nameInput = m.host.querySelector('form input[name="name"]') as HTMLInputElement;
    await act(async () => { setNativeValue(nameInput, '編集後社名'); });
    await clickByText(m.host, '保存');
    assert.equal(patchVersionSeen, 1, 'AccountForm must submit pinned version 1, not background version 2');
  } finally {
    await m.unmount();
  }
});

test('R5-P1-05: SendEmailModal clears applied template subject/body when contact disappears and blocks send after manual edit until acknowledged', async () => {
  const tplDef = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') {
      return jsonResponse(200, { items: [{ id: 'tpl1', name: '挨拶', shared: true }] });
    }
    if (method === 'POST' && path === '/api/email-templates/tpl1/render') {
      return tplDef.promise;
    }
    return jsonResponse(404, { error: 'unexpected' });
  };

  const c1 = { id: 'c1', name: '佐藤 健', email: 'sato@example.jp', anonymized: false };
  const m = await mount(React.createElement(SendEmailModal, {
    dealId: 'd1', dealName: '商談1', contacts: [c1], onClose: () => {}, onSent: () => {}, say: () => {},
  }));
  try {
    const subjectInput = () => [...m.host.querySelectorAll('label')].find((l) => l.textContent?.startsWith('件名'))?.htmlFor;
    const bodyEl = () => m.host.querySelector('textarea') as HTMLTextAreaElement;
    const tplSelect = [...m.host.querySelectorAll('label')].find((l) => l.textContent === 'テンプレートを差し込む')?.htmlFor;

    // 1. Applied template cleared automatically when contact disappears (verify .value!)
    await act(async () => { setNativeValue(m.host.querySelector(`#${tplSelect}`) as HTMLSelectElement, 'tpl1'); });
    await act(async () => { tplDef.resolve(jsonResponse(200, { subject: '佐藤様への件名', body: '佐藤様への本文' })); });
    await flush();
    assert.equal((m.host.querySelector(`#${subjectInput()}`) as HTMLInputElement).value, '佐藤様への件名');
    assert.equal(bodyEl().value, '佐藤様への本文');

    await m.rerender(React.createElement(SendEmailModal, {
      dealId: 'd1', dealName: '商談1', contacts: [], onClose: () => {}, onSent: () => {}, say: () => {},
    }));
    assert.equal((m.host.querySelector(`#${subjectInput()}`) as HTMLInputElement).value, '', 'template subject cleared');
    assert.equal(bodyEl().value, '', 'template body cleared');
    assert.equal((m.host.querySelector('input[type="email"]') as HTMLInputElement).value, '', 'auto-filled email cleared');
  } finally {
    await m.unmount();
  }

  // 2. Manual edit after applying template blocks send until acknowledged; manual email modified while contact selected survives removal
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [{ id: 'tpl1', name: '挨拶', shared: true }] });
    if (method === 'POST' && path === '/api/email-templates/tpl1/render') return jsonResponse(200, { subject: 'A様件名', body: 'A様本文' });
    return jsonResponse(404, { error: 'unexpected' });
  };
  const m2 = await mount(React.createElement(SendEmailModal, {
    dealId: 'd1', dealName: '商談1', contacts: [c1], onClose: () => {}, onSent: () => {}, say: () => {},
  }));
  try {
    const tplSelect = [...m2.host.querySelectorAll('label')].find((l) => l.textContent === 'テンプレートを差し込む')?.htmlFor;
    await act(async () => { setNativeValue(m2.host.querySelector(`#${tplSelect}`) as HTMLSelectElement, 'tpl1'); });
    await flush();
    await act(async () => {
      setNativeValue(m2.host.querySelector('textarea') as HTMLTextAreaElement, 'A様本文＋手動追記');
      setNativeValue(m2.host.querySelector('input[type="email"]') as HTMLInputElement, 'manual-while-selected@example.jp');
    });
    await m2.rerender(React.createElement(SendEmailModal, {
      dealId: 'd1', dealName: '商談1', contacts: [], onClose: () => {}, onSent: () => {}, say: () => {},
    }));
    assert.equal((m2.host.querySelector('input[type="email"]') as HTMLInputElement).value, 'manual-while-selected@example.jp');
    assert.equal((m2.host.querySelector('textarea') as HTMLTextAreaElement).value, 'A様本文＋手動追記', 'manual body edit must survive contact removal');
    const submitBtn = m2.host.querySelector('button[type="submit"]') as HTMLButtonElement;
    assert.equal(submitBtn.disabled, true, 'send blocked until acknowledged');
    await clickByText(m2.host, '確認しました');
    assert.equal(submitBtn.disabled, false);
  } finally {
    await m2.unmount();
  }
});

test('R5-P2-02 & R5-P3-04: ContactRolesPanel shows contacts error retry and clears draftBaseToken when reverted to clean', async () => {
  let token = 'tok-1';
  const postTokens: string[] = [];
  let retried = 0;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: token });
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      postTokens.push(body.contactRolesToken);
      return jsonResponse(201, { id: 'r1', contactRolesToken: 'tok-3' });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };

  const cList = [{ id: 'c1', name: '佐藤 健', title: '部長' }];
  const m = await mount(React.createElement(ContactRolesPanel, {
    dealId: 'd1', contacts: [], contactsUnavailable: true, contactsError: '担当者一覧を読み込めませんでした。',
    onRetryContacts: () => { retried += 1; }, refreshKey: 0, onChanged: () => {},
  }));
  try {
    assert.match(m.host.textContent ?? '', /担当者一覧を読み込めませんでした/);
    await clickByText(m.host, '再試行');
    assert.equal(retried, 1);

    // Become available, dirty then revert to clean -> draftBaseToken must clear so routine GET token tok-2 is used next!
    await m.rerender(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: cList, refreshKey: 0, onChanged: () => {} }));
    await act(async () => { setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '一時メモ'); });
    await act(async () => { setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, ''); });
    token = 'tok-2';
    await m.rerender(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: cList, refreshKey: 1, onChanged: () => {} }));
    await act(async () => { setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c1'); });
    await clickByText(m.host, '登録');
    assert.deepEqual(postTokens, ['tok-2'], 'clean revert must clear stale draftBaseToken');
  } finally {
    await m.unmount();
  }
});

test('R5-P2-03, LOCK_CONFLICT GET count, and real read-only RelationMapPanel', async () => {
  let getCount = 0;
  let postCalls = 0;
  let c2Visible = true;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      getCount += 1;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '鈴木 花', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '情シス', reportsToContactId: null, reportsToStatus: 'none' },
          ...(c2Visible ? [{ id: 'c2', name: '田中 二郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', reportsToContactId: null, reportsToStatus: 'none' }] : []),
        ],
        deals: [{ id: 'd1', name: '商談1', stage: 'proposal' }],
        selectedDeal: { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      postCalls += 1;
      return jsonResponse(409, { error: 'lock', code: 'LOCK_CONFLICT' });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };

  const m = await mount(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1', refreshKey: 0 }));
  try {
    await clickByAria(m.host, '鈴木 花（課長・情シス） の役割を登録');
    await act(async () => { setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '守る下書き'); });

    // LOCK_CONFLICT must fire POST once, show conflict guidance, and NOT trigger extra GET
    const getsBeforeLock = getCount;
    await clickByText(m.host, '役割を保存');
    assert.equal(postCalls, 1, 'LOCK_CONFLICT test must actually submit POST once');
    assert.match(m.host.textContent ?? '', /ほかの処理と重なりました/);
    assert.equal(getCount, getsBeforeLock, 'LOCK_CONFLICT must not auto-reload');

    // Open transition confirmation to c2, then make c2 disappear on reload -> c1 draft stays intact! (R5-P2-03)
    await clickByAria(m.host, '田中 二郎（部長・営業） の役割を登録');
    assert.match(m.host.textContent ?? '', /別の担当者に切り替えますか/);
    c2Visible = false;
    await m.rerender(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1', refreshKey: 1 }));
    assert.equal(m.host.textContent?.includes('別の担当者に切り替えますか'), false, 'pending confirmation cleared when target vanished');
    assert.equal((m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '守る下書き');
  } finally {
    await m.unmount();
  }

  // Real read-only fixture (no reports-to read/edit, no role edit, no token, includes externalRoles)
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: false, canEditReportsTo: false,
        contacts: [{ id: 'c1', name: '閲覧 のみ', ownerId: 'u1', version: 1, anonymized: false, title: '担当' }],
        deals: [{ id: 'd1', name: '商談1', stage: 'proposal' }],
        selectedDeal: { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: false },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '閲覧 のみ', role: 'champion', isPrimary: true, note: '閲覧専用', anonymized: false }],
        externalRoles: [{ id: 'r2', dealId: 'd1', contactId: 'c-ext', contactName: '他社 閲覧', accountName: '他社株式会社', role: 'evaluator', isPrimary: false, note: '他社閲覧専用', anonymized: false }],
      });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };
  const mRo = await mount(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1' }));
  try {
    assert.match(mRo.host.textContent ?? '', /閲覧専用/);
    assert.match(mRo.host.textContent ?? '', /他社閲覧専用/);
    const actionBtns = [...mRo.host.querySelectorAll('button')].filter((b) => /編集|登録|削除|外す|保存/.test(b.textContent ?? '') || /編集|登録|削除|外す/.test(b.getAttribute('aria-label') ?? ''));
    assert.equal(actionBtns.length, 0, 'zero edit/delete buttons anywhere in read-only panel including external roles');
    assert.equal([...mRo.host.querySelectorAll('th[scope="col"]')].some((th) => th.textContent === '上司'), false);
    const cardBtn = [...mRo.host.querySelectorAll('button')].find((b) => b.textContent?.includes('閲覧 のみ'));
    assert.ok(cardBtn, 'contact card exists');
    await act(async () => { (cardBtn as HTMLButtonElement).click(); });
    await flush();
    assert.equal(mRo.host.querySelectorAll('select, input, textarea').length, 0, 'clicking card in read-only mode must not open any editor');
  } finally {
    await mRo.unmount();
  }
});

test('R6-P1-01 & R7-P1-01 & R7-P2-02: DealDrawer clears stale detail, Map, Roles, and open SendEmailModal on 403/404 reload or child access_lost, and ignores late PATCH success', async () => {
  let dealGetStatus = 200;
  let patchConflict = true;
  let mapStatus = 200;
  const latePatch = deferred<any>();
  let holdPatch = false;
  let closed = 0;
  const route = dealBaseRoutes({
    deal: async () => (dealGetStatus === 200 ? jsonResponse(200, mockDealDetail()) : jsonResponse(dealGetStatus, { error: '商談にアクセスできません' })),
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '秘密 太郎', title: '部長', department: '営業', email: 'secret@example.jp', phone: '', anonymized: false }]),
    roles: async () => jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '秘密 太郎', contactTitle: '部長', role: 'champion', isPrimary: false, note: '非開示メモ' }], contactRolesToken: 'tok-1' }),
    map: async () => (mapStatus === 200
      ? jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '秘密 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      })
      : jsonResponse(mapStatus, { error: '閲覧権限がありません' })),
    patchDeal: async () => {
      if (holdPatch) return latePatch.promise;
      return patchConflict ? jsonResponse(409, { error: 'conflict' }) : jsonResponse(200, mockDealDetail());
    },
  });
  fetchHandler = async (method, path, body, init) => {
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    return route(method, path, body, init);
  };

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => { closed += 1; }, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    // Actually open SendEmailModal BEFORE 403 reload!
    await clickByText(m.host, 'メール送信');
    assert.match(m.host.textContent ?? '', /メール送信（合成商談）/);
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '更新名'); });
    await clickByText(m.host, '変更を保存');
    dealGetStatus = 403;
    await clickByText(m.host, '読み直す');
    assert.equal(m.host.textContent?.includes('メール送信（合成商談）'), false, 'open SendEmailModal closed on 403');
    assert.equal(m.host.textContent?.includes('秘密 太郎'), false, 'stale contact cleared on 403');
    assert.equal(m.host.textContent?.includes('非開示メモ'), false, 'stale role cleared on 403');
    assert.equal(Boolean(m.host.querySelector('svg[role="img"]')), false, 'stale map cleared on 403');
    assert.match(m.host.textContent ?? '', /商談を表示できません/);
    await clickByAria(m.host, '閉じる');
    assert.equal(closed, 1, 'drawer can close cleanly after access loss');
  } finally {
    await m.unmount();
  }

  // Child access_lost -> verifyDealAccess returns 404 while a PATCH is in flight -> late PATCH success must NOT resurrect deal!
  dealGetStatus = 200;
  mapStatus = 404;
  holdPatch = true;
  let patchStarts = 0;
  const origPatch = route;
  fetchHandler = async (method, path, body, init) => {
    if (method === 'PATCH' && path === '/api/deals/d1') patchStarts += 1;
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    return origPatch(method, path, body, init);
  };
  const m2 = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    assert.match(m2.host.textContent ?? '', /非開示メモ/);
    await act(async () => { setNativeValue(m2.host.querySelector('input[name="name"]') as HTMLInputElement, '遅延更新'); });
    await clickByText(m2.host, '変更を保存');
    assert.equal(patchStarts, 1, 'PATCH must actually start before access loss');
    dealGetStatus = 404;
    const tabs = [...m2.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(60);
    assert.equal(m2.host.textContent?.includes('非開示メモ'), false, 'child access_lost + deal 404 clears stale UI');
    assert.match(m2.host.textContent ?? '', /商談を表示できません/);
    await act(async () => { latePatch.resolve(jsonResponse(200, mockDealDetail({ name: '復活してはいけない商談', version: 2 }))); });
    await flush();
    assert.equal(m2.host.textContent?.includes('復活してはいけない商談'), false, 'late PATCH success must not resurrect deal after access loss');
    assert.match(m2.host.textContent ?? '', /商談を表示できません/);
  } finally {
    await m2.unmount();
  }

  // R8-P1-01: Queued verifyDealAccess re-runs when second access_lost arrives during first in-flight check
  const firstVerify = deferred<any>();
  let dealGets = 0;
  let rolesFail403 = false;
  fetchHandler = dealBaseRoutes({
    deal: async () => {
      dealGets += 1;
      if (dealGets === 1) return jsonResponse(200, mockDealDetail());
      if (dealGets === 2) return firstVerify.promise;
      return jsonResponse(403, { error: '権限喪失' });
    },
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '秘密 太郎', title: '部長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => (rolesFail403
      ? jsonResponse(403, { error: '権限なし' })
      : jsonResponse(200, { items: [], contactRolesToken: 'tok-1' })),
    map: async () => jsonResponse(403, { error: '権限なし' }),
  });
  const m3 = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m3.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    rolesFail403 = true;
    await act(async () => { tabs[1].click(); });
    await flush(30);
    assert.equal(dealGets, 2, 'first verifyDealAccess in flight');
    await act(async () => { firstVerify.resolve(jsonResponse(200, mockDealDetail())); });
    await flush(60);
    assert.ok(dealGets >= 3, `queued verifyDealAccess must re-run (got ${dealGets})`);
    assert.match(m3.host.textContent ?? '', /商談を表示できません/);
  } finally {
    await m3.unmount();
  }
});

test('R6-P1-02 & R7-P1-02: both Roles-first and Map-first/Roles-late orders detect vanished external role and hide it immediately', async () => {
  // Order 1: Roles resolves first WITH c-ext-1, then Map resolves WITHOUT c-ext-1
  const pendingRoles = deferred<any>();
  let rolesCalls = 0;
  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rolesCalls += 1;
      if (rolesCalls === 1) {
        return jsonResponse(200, {
          items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '他社 機密花子', contactTitle: '部長', role: 'evaluator', isPrimary: false, note: '他社秘密メモ' }],
          contactRolesToken: 'tok-1',
        });
      }
      return pendingRoles.promise;
    },
    map: async () => jsonResponse(200, {
      account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
      contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
      deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
      selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
      inAccountRoles: [], externalRoles: [],
    }),
  });

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    assert.match(activePanel(m.host).textContent ?? '', /他社 機密花子/);
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush(10);
    assert.equal(activePanel(m.host).textContent?.includes('他社 機密花子'), false, 'vanished external contact hidden immediately on Roles while refetching');
    assert.equal(activePanel(m.host).textContent?.includes('他社秘密メモ'), false, 'vanished external note hidden immediately');
    await act(async () => { pendingRoles.resolve(jsonResponse(200, { items: [], contactRolesToken: 'tok-2' })); });
    await flush();
  } finally {
    await m.unmount();
  }

  // Order 2: Map-first / Roles-late (stale Roles GET starts BEFORE Map GET, finishes AFTER Map GET with c-ext-1)
  const slowStaleRoles = deferred<any>();
  const refetchRoles = deferred<any>();
  let rCall = 0;
  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rCall += 1;
      if (rCall === 1) return slowStaleRoles.promise;
      return refetchRoles.promise;
    },
    map: async () => jsonResponse(200, {
      account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
      contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
      deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
      selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
      inAccountRoles: [], externalRoles: [],
    }),
  });
  const m2 = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m2.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => {
      slowStaleRoles.resolve(jsonResponse(200, {
        items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '遅着 他社機密', contactTitle: '部長', role: 'evaluator', isPrimary: false, note: '遅着メモ' }],
        contactRolesToken: 'tok-1',
      }));
    });
    await flush(20);
    await act(async () => { tabs[0].click(); });
    await flush(10);
    assert.ok(rCall >= 2, `stale Roles must trigger refetch (rCall=${rCall})`);
    assert.equal(activePanel(m2.host).textContent?.includes('遅着 他社機密'), false, 'stale late Roles response must be immediately hidden against newer Map');
    await act(async () => { refetchRoles.resolve(jsonResponse(200, { items: [], contactRolesToken: 'tok-2' })); });
    await flush();
  } finally {
    await m2.unmount();
  }

  // Order 3 (R8-P1-02): stale Map starts BEFORE newer empty Roles, finishes LATE with c-ext-1 -> Map must refetch and hide c-ext-1!
  const staleMap = deferred<any>();
  let mapCalls = 0;
  let rCall3 = 0;
  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rCall3 += 1;
      return rCall3 === 1
        ? jsonResponse(500, { error: '一時障害' })
        : jsonResponse(200, { items: [], contactRolesToken: 'tok-2' });
    },
    map: async () => {
      mapCalls += 1;
      if (mapCalls === 1) return staleMap.promise;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [], externalRoles: [],
      });
    },
  });
  const m3 = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m3.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    // Start stale Map GET (tick < Roles retry tick)
    await act(async () => { tabs[1].click(); });
    await flush(10);
    // Switch back to detail and retry Roles -> newer Roles returns []
    await act(async () => { tabs[0].click(); });
    await flush(10);
    await clickByText(activePanel(m3.host), '再試行');
    await flush(10);
    // Now stale Map resolves late WITH c-ext-1 -> symmetric reconciliation must trigger Map refetch (mapCalls >= 2)
    await act(async () => {
      staleMap.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '遅着マップ機密', accountName: '他社', role: 'evaluator', isPrimary: false, note: '遅着マップメモ', anonymized: false }],
      }));
    });
    await flush(40);
    assert.ok(mapCalls >= 2, `stale late Map must trigger refetch (mapCalls=${mapCalls})`);
    await act(async () => { tabs[1].click(); });
    await flush();
    assert.equal(activePanel(m3.host).textContent?.includes('遅着マップ機密'), false, 'stale Map external contact hidden after symmetric refetch');
  } finally {
    await m3.unmount();
  }
});

test('R6-P1-03: stage change after addNote uses base.version (not deal.version) so external edits cannot be overwritten', async () => {
  const stageVersions: number[] = [];
  let notePostCalls = 0;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1, primary_contact_id: 'c1' }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [
        { id: 'c1', name: '担当A', title: '', department: '', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '担当B', title: '', department: '', email: '', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'POST' && path === '/api/deals/d1/notes') {
      notePostCalls += 1;
      return jsonResponse(200, mockDealDetail({ version: 2, primary_contact_id: 'c2' }));
    }
    if (method === 'PATCH' && path === '/api/deals/d1') {
      stageVersions.push(body.version);
      return jsonResponse(409, { error: 'version conflict' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const noteHost = m.host.querySelector('[data-rock-nobita-field="活動の内容"] nobita-editor') as HTMLElement;
    assert.ok(noteHost, 'note editor exists');
    await act(async () => {
      noteHost.dispatchEvent(new dom.window.CustomEvent('nobita-change', {
        detail: { doc: docFromPlainText('電話メモ'), source: 'update' },
        bubbles: true,
      }));
    });
    await flush();
    await clickByText(m.host, '記録する');
    assert.equal(notePostCalls, 1, 'addNote must actually POST note and advance deal.version to 2');
    const proposalStageBtn = [...m.host.querySelectorAll('[role="group"][aria-label="ステージ"] button')].find((b) => b.textContent?.trim() === '提案') as HTMLButtonElement;
    await act(async () => { proposalStageBtn.click(); });
    await flush();
    assert.deepEqual(stageVersions, [1], 'stage change must send base.version (1), never advanced deal.version');
  } finally {
    await m.unmount();
  }
});

test('R6-P1-04 & R7-P1-03 & R8-P1-03 & R8-P2-02: SendEmailModal invalidates template on A->B switch & direct email edit, clears contactId on divergent email, and preserves manual edits during pending render', async () => {
  let sendCalls = 0;
  const renderBodies: any[] = [];
  let pendingRender: ReturnType<typeof deferred<any>> | null = null;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [{ id: 'tpl1', name: '挨拶', shared: true }] });
    if (method === 'POST' && path === '/api/email-templates/tpl1/render') {
      renderBodies.push(body);
      if (pendingRender) return pendingRender.promise;
      return jsonResponse(200, { subject: 'A様向け件名', body: 'A様向け本文' });
    }
    if (method === 'POST' && path === '/api/sync/send-email') {
      sendCalls += 1;
      return jsonResponse(200, { ok: true, provider: 'google', messageId: 'm1', recorded: true });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };

  const contacts = [
    { id: 'cA', name: '担当A', email: 'a@example.jp', anonymized: false },
    { id: 'cB', name: '担当B', email: 'b@example.jp', anonymized: false },
  ];
  const m = await mount(React.createElement(SendEmailModal, {
    dealId: 'd1', dealName: '商談1', contacts, onClose: () => {}, onSent: () => {}, say: () => {},
  }));
  try {
    const contactSelect = () => m.host.querySelector('select[aria-label="担当者から選択"]') as HTMLSelectElement;
    const tplSelect = () => m.host.querySelector('select[aria-label="テンプレートを差し込む"]') as HTMLSelectElement;
    const emailInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    const subj = () => m.host.querySelector('input[aria-label="件名"]') as HTMLInputElement;
    const body = () => m.host.querySelector('textarea[aria-label="本文"]') as HTMLTextAreaElement;

    // 1. Purely generated template cleared on A -> B switch
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    assert.equal(subj().value, 'A様向け件名');
    await act(async () => { setNativeValue(contactSelect(), 'cB'); });
    await flush();
    assert.equal(subj().value, '', 'switching A->B clears generated subject');
    assert.equal(body().value, '', 'switching A->B clears generated body');

    // 2. Direct email edit after template apply clears generated content; with manual edit blocks valid-looking programmatic submit
    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    await act(async () => { setNativeValue(emailInput(), 'other@example.jp'); });
    await flush();
    assert.equal(subj().value, '', 'direct email edit clears generated subject');
    assert.equal(body().value, '', 'direct email edit clears generated body');

    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    await act(async () => { setNativeValue(body(), 'A様向け本文＋追記'); });
    await act(async () => { setNativeValue(contactSelect(), 'cB'); });
    await flush();
    // Fill valid subject so ALL HTML5 required constraints pass -> proves send() handler guard itself stops submission!
    await act(async () => { setNativeValue(subj(), '手動件名'); });
    assert.equal(body().value, 'A様向け本文＋追記', 'manual body kept on A->B switch');
    const submitBtn = m.host.querySelector('button[type="submit"]') as HTMLButtonElement;
    assert.equal(submitBtn.disabled, true);
    await act(async () => { m.host.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    assert.equal(sendCalls, 0, 'send() handler must block valid submit while templateContactInvalidated is true');
    await clickByText(m.host, '確認しました');
    assert.equal(submitBtn.disabled, false);

    // 3. Direct email edit while template render is pending discards stale render result
    await act(async () => { setNativeValue(subj(), ''); setNativeValue(body(), ''); });
    pendingRender = deferred<any>();
    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush(10);
    await act(async () => { setNativeValue(emailInput(), 'typed-mid-render@example.jp'); });
    await act(async () => { pendingRender!.resolve(jsonResponse(200, { subject: '遅着A件名', body: '遅着A本文' })); });
    await flush();
    assert.equal(subj().value, '', 'pending render discarded on direct email edit');
    assert.equal(body().value, '', 'pending render body discarded on direct email edit');

    // 4. R8-P1-03: direct email edit cleared contactId, so re-applying template MUST omit contactId!
    assert.equal(contactSelect().value, '', 'contactId cleared when email diverged');
    pendingRender = null;
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    assert.equal('contactId' in (renderBodies[renderBodies.length - 1] ?? {}), false, 're-applied template after direct email edit must not send old contactId');

    // 5. R8-P2-02: manual subject/body edit during pending render is NOT overwritten on resolve
    pendingRender = deferred<any>();
    await act(async () => { setNativeValue(tplSelect(), ''); setNativeValue(subj(), ''); setNativeValue(body(), ''); });
    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush(10);
    await act(async () => { setNativeValue(subj(), '生成中に手入力した件名'); });
    await act(async () => { pendingRender!.resolve(jsonResponse(200, { subject: '上書き禁止件名', body: '生成本文' })); });
    await flush();
    assert.equal(subj().value, '生成中に手入力した件名', 'manual subject edit during pending render must survive');
    assert.equal(body().value, '生成本文', 'untouched body still receives rendered text');
  } finally {
    await m.unmount();
  }
});

test('R6-P2-01, R6-P2-02 & R6-P3-03: DealDrawer retry keeps Roles draft, clears auxError, and reverts unsaved anonymized primaryContactId', async () => {
  const retryContacts = deferred<any>();
  let contactsCall = 0;
  let patchBodies: any[] = [];
  let anonOnNextPatch = true;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '新担当2', title: '', department: '', email: '', phone: '', anonymized: false },
        ]);
      }
      if (contactsCall === 2) return jsonResponse(500, { error: '一時障害' });
      return retryContacts.promise;
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '主担当1', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') {
      patchBodies.push(body);
      if (anonOnNextPatch) {
        anonOnNextPatch = false;
        return jsonResponse(422, { error: '匿名化済み', code: 'CONTACT_ANONYMIZED' });
      }
      return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', name: body.name, version: 2 }));
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    // Select c2 in Roles draft (note: before failure)
    await act(async () => { setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2'); });
    await act(async () => { setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '維持するメモ'); });
    // Select unsaved c2 as primaryContactId and save -> 422 CONTACT_ANONYMIZED reverts primaryContactId to c1 and triggers contactsCall=2 (500)
    await act(async () => { setNativeValue(m.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m.host, '変更を保存');
    assert.equal((m.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement).value, 'c1', 'unsaved anonymized primaryContactId reverted to base');
    assert.match(m.host.textContent ?? '', /連絡先を読み込めませんでした/);

    // Click Retry while contacts GET stays pending -> fieldset stays disabled/hidden until resolved, keeping Roles draft state intact (R6-P2-01)
    await clickByText(m.host, '再試行');
    await flush(10);
    // Resolve retry with c1 & c2 -> draft still intact and auxError banner cleared (R6-P3-03)
    await act(async () => {
      retryContacts.resolve(jsonResponse(200, [
        { id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '新担当2', title: '', department: '', email: '', phone: '', anonymized: false },
      ]));
    });
    await flush();
    assert.equal((m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement).value, 'c2');
    assert.equal((m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '維持するメモ');
    assert.equal(m.host.textContent?.includes('連絡先を読み込めませんでした'), false, 'auxError cleared after retry succeeds');

    // Subsequent unrelated save does NOT re-send c2
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '更新名'); });
    await clickByText(m.host, '変更を保存');
    assert.equal(patchBodies.length, 2, 'must actually execute second PATCH');
    assert.equal('primaryContactId' in patchBodies[1], false, 'reverted primaryContactId must not re-send c2');
  } finally {
    await m.unmount();
  }

  // Ordinary 422 (without CONTACT_ANONYMIZED code) on primaryContactId save refreshes contacts, reverts vanished selection, AND invalidates Map/Roles (R7-P2-01 & R8-P1-06)
  let cCall2 = 0;
  let ordMapGets = 0;
  let ordRolesGets = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      cCall2 += 1;
      return cCall2 === 1
        ? jsonResponse(200, [
          { id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '消える担当2', title: '', department: '', email: '', phone: '', anonymized: false },
        ])
        : jsonResponse(200, [{ id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') { ordRolesGets += 1; return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' }); }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      ordMapGets += 1;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '主担当1', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
          ...(ordMapGets === 1 ? [{ id: 'c2', name: '消える担当2', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }] : []),
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(422, { error: '担当者が見つかりません' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mOrd = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mOrd.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    const mapBefore = ordMapGets;
    const rolesBefore = ordRolesGets;
    await act(async () => { setNativeValue(mOrd.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    await clickByText(mOrd.host, '変更を保存');
    await flush(30);
    assert.ok(cCall2 >= 2, 'ordinary 422 on primaryContactId must refresh contacts');
    assert.ok(ordMapGets > mapBefore, 'ordinary 422 contact disappearance must invalidate Map');
    assert.ok(ordRolesGets > rolesBefore, 'ordinary 422 contact disappearance must invalidate Roles');
    assert.equal((mOrd.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement).value, 'c1', 'vanished unsaved primaryContactId reverted after ordinary 422');
  } finally {
    await mOrd.unmount();
  }
});

test('R6-P2-03 & R6-P3-02: AccountDrawer hides stale rollup on 500, distinguishes /deals 500 from empty, pins archive version, and resolves >90d stage via checklist', async () => {
  let accountStatus = 200;
  let accountVersion = 1;
  let dealsStatus = 500;
  let mapStatus = 200;
  let archiveVersionSeen = 0;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/accounts/a1') {
      return accountStatus === 200
        ? jsonResponse(200, accountBody({ version: accountVersion, open_count: 0, open_amount: 0, stalled_count: 2 }))
        : jsonResponse(accountStatus, { error: '取引先取得失敗' });
    }
    if (method === 'GET' && path === '/api/deals') {
      return dealsStatus === 200 ? jsonResponse(200, []) : jsonResponse(500, { error: '商談一覧障害' });
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [{ id: 'p1', name: '既定', isDefault: true, stages: [{ key: 'won', label: '既定受注', category: 'won', probability: 100, stallDays: 0, sort: 1 }] }] });
    if (method === 'GET' && path === '/api/custom-fields?objectType=account') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/accounts/a1/hierarchy') {
      return jsonResponse(200, { account: { id: 'a1', name: '合成商社', industry: 'IT', parentAccountId: null }, parent: null, children: [], rollup: { descendantCount: 0, openCount: 0, openAmount: 0, wonCount: 0, wonAmount: 0 } });
    }
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts/a1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '鈴木 花', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd-old', name: '古い終了商談', stage: 'won' }],
        selectedDeal: null, inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'GET' && path === '/api/accounts/a1/relation-map?dealId=d-old') {
      return mapStatus === 200
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '鈴木 花', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd-old', name: '古い終了商談', stage: 'won' }],
          selectedDeal: { id: 'd-old', name: '古い終了商談', stage: 'won', canEditRoles: false },
          inAccountRoles: [], externalRoles: [],
        })
        : jsonResponse(mapStatus, { error: 'not found' });
    }
    if (method === 'GET' && path === '/api/deals/d-old/checklist') {
      return jsonResponse(200, { dealId: 'd-old', stage: 'won', stageLabel: '特別受注ステージ', pipelineId: 'p2', items: [], completedCount: 0, totalCount: 0 });
    }
    if (method === 'POST' && path === '/api/accounts/a1/archive') {
      archiveVersionSeen = body.version;
      return jsonResponse(409, { error: 'conflict' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 0, open: () => {}, onClose: () => {}, me: baseMe() }));
  try {
    // 1. /deals 500 shows error + retry button (NOT "あなたが見える商談はありません")
    assert.equal(m.host.textContent?.includes('あなたが見える商談はありません'), false, '/deals 500 must not display empty state');
    assert.match(m.host.textContent ?? '', /商談一覧障害/);

    // 2. Pin archive dialog version across background refresh
    await clickByText(m.host, 'アーカイブ');
    accountVersion = 2;
    await m.rerender(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 1, open: () => {}, onClose: () => {}, me: baseMe() }));
    await clickByText(m.host, 'アーカイブする');
    assert.equal(archiveVersionSeen, 1, 'AccountArchiveDialog must submit pinned version 1');
    await clickByText(m.host, 'やめる');

    // 3. Select >90d closed deal -> resolves custom stage label via checklist API (R6-P3-02); retry /deals to verify recovery
    dealsStatus = 200;
    await clickByText(m.host, '再試行');
    assert.match(m.host.textContent ?? '', /あなたが見える商談はありません/, '/deals retry recovers empty state');
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    const dealSelect = m.host.querySelector('select') as HTMLSelectElement;
    await act(async () => { setNativeValue(dealSelect, 'd-old'); });
    await flush();
    assert.match(m.host.textContent ?? '', /特別受注ステージ/);

    // 4. Selected-deal 404 + account refetch 500 hides stale stalled badge & open count, closes open ArchiveDialog, and disables Archive button (R6-P2-03 & R7-P1-05)
    await clickByText(m.host, 'アーカイブ');
    assert.match(m.host.textContent ?? '', /アーカイブする/);
    accountStatus = 500;
    mapStatus = 404;
    await act(async () => { setNativeValue(dealSelect, ''); });
    await flush();
    await act(async () => { setNativeValue(dealSelect, 'd-old'); });
    await flush();
    assert.equal(m.host.textContent?.includes('アーカイブする'), false, 'open ArchiveDialog closed on summaryInvalidated');
    assert.equal(m.host.textContent?.includes('停滞 2件'), false, 'stale stalled_count hidden after invalidation + 500');
    assert.match(m.host.textContent ?? '', /再読み込み待ち/);
    assert.match(m.host.textContent ?? '', /グループ集計を再読み込みしています/, 'AccountHierarchyPanel rollup hidden during summaryInvalidated');
    const archBtn = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ') as HTMLButtonElement;
    assert.equal(archBtn.disabled, true, 'archive button disabled when summaryInvalidated');
  } finally {
    await m.unmount();
  }

  // 5. Account 403 closes open AccountForm AND suppresses late onSaved notice; Account Map missing knownDealIds invalidates detail deals (R7-P1-04 & R7-P1-05 & R8-P1-05)
  accountStatus = 200;
  dealsStatus = 200;
  mapStatus = 200;
  const lateAccountSave = deferred<any>();
  let accountPatchStarts = 0;
  let accountChangedCalls = 0;
  let accountDeals: any[] = [{ id: 'd-known', name: '既知の秘密商談', account_id: 'a1', stage: 'proposal', amount: 500000, close_date: '2027-06-30', is_stalled: false }];
  let mapDeals: any[] = [];
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/accounts/a1') {
      return accountStatus === 200 ? jsonResponse(200, accountBody({ version: 1 })) : jsonResponse(accountStatus, { error: '権限なし' });
    }
    if (method === 'PATCH' && path === '/api/accounts/a1') {
      accountPatchStarts += 1;
      return lateAccountSave.promise;
    }
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, accountDeals);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/custom-fields?objectType=account') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/accounts/a1/hierarchy') {
      return jsonResponse(200, { account: { id: 'a1', name: '合成商社', industry: 'IT', parentAccountId: null }, parent: null, children: [], rollup: { descendantCount: 0, openCount: 0, openAmount: 0, wonCount: 0, wonAmount: 0 } });
    }
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/accounts/a1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [], deals: mapDeals, selectedDeal: null, inAccountRoles: [], externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mAcc = await mount(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 0, open: () => {}, onClose: () => {}, onChanged: () => { accountChangedCalls += 1; }, me: baseMe() }));
  try {
    assert.match(mAcc.host.textContent ?? '', /既知の秘密商談/);
    // Map returns deals=[] while detail had d-known -> triggers reload with accountDeals=[]
    accountDeals = [];
    const tabs = [...mAcc.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    assert.equal(mAcc.host.textContent?.includes('既知の秘密商談'), false, 'vanished known deal invalidated on AccountDrawer detail');

    await clickByText(mAcc.host, '編集');
    const nameInput = mAcc.host.querySelector('form input[name="name"]') as HTMLInputElement;
    assert.ok(Boolean(nameInput), 'AccountForm opened');
    await act(async () => { setNativeValue(nameInput, '遅延保存社名'); });
    await clickByText(mAcc.host, '保存');
    assert.equal(accountPatchStarts, 1, 'AccountForm PATCH must actually start');
    accountStatus = 403;
    const changedBefore403 = accountChangedCalls;
    await mAcc.rerender(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 1, open: () => {}, onClose: () => {}, onChanged: () => { accountChangedCalls += 1; }, me: baseMe() }));
    assert.equal(Boolean(mAcc.host.querySelector('form input[name="name"]')), false, 'open AccountForm closed on 403');
    await act(async () => { lateAccountSave.resolve(jsonResponse(200, accountBody({ id: 'a1', name: '復活禁止の旧社名', version: 2 }))); });
    await flush();
    assert.equal(accountChangedCalls, changedBefore403, 'late onSaved must not invoke onChanged after 403');
    // Even after access recovers (200), stale late notice MUST NOT reappear!
    accountStatus = 200;
    await mAcc.rerender(React.createElement(AccountDrawer, { accountId: 'a1', refreshKey: 2, open: () => {}, onClose: () => {}, onChanged: () => { accountChangedCalls += 1; }, me: baseMe() }));
    assert.match(mAcc.host.textContent ?? '', /合成商社/, 'recovered account detail actually rendered');
    assert.equal(mAcc.host.textContent?.includes('復活禁止の旧社名'), false, 'late AccountForm onSaved notice must not resurrect even after access recovers');
  } finally {
    await mAcc.unmount();
  }
});

test('R6-P2-04, R6-P2-05 & R6-P3-01: RelationMapPanel clears notice on invalidation, revalidates switch_deal target, and restores focus when closing one of two editors', async () => {
  let deal2Visible = true;
  const pendingReload = deferred<any>();
  let holdReload = false;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/accounts/a1/relation-map')) {
      if (holdReload) return pendingReload.promise;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '通知 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [
          { id: 'd1', name: '商談1', stage: 'proposal' },
          ...(deal2Visible ? [{ id: 'd2', name: '商談2', stage: 'proposal' }] : []),
        ],
        selectedDeal: path.includes('dealId=d1') ? { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: true, contactRolesToken: 'tok-1' } : null,
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      return jsonResponse(201, { id: 'r1', contactRolesToken: 'tok-2' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };

  const m = await mount(React.createElement(RelationMapPanel, { mode: 'account', accountId: 'a1', refreshKey: 0, invalidationRev: 0 }));
  try {
    // Select d1, open BOTH manager and role editors on c1 (R6-P3-01)
    await act(async () => { setNativeValue(m.host.querySelector('select') as HTMLSelectElement, 'd1'); });
    await flush();
    await clickByAria(m.host, '通知 太郎（課長） の上司を変更');
    await clickByAria(m.host, '通知 太郎（課長） の役割を登録');
    // Close role editor while manager editor stays open -> focus moves specifically to the remaining editor container element (NOT body or heading)
    const editorContainer = m.host.querySelector('[tabindex="-1"]:has(select[aria-label="上司"])') as HTMLElement | null
      ?? [...m.host.querySelectorAll('[tabindex="-1"]')].find((el) => el.textContent?.includes('上司を設定: 通知 太郎（課長）') && el.tagName === 'DIV') as HTMLElement | null;
    assert.ok(Boolean(editorContainer), 'remaining manager editor container exists');
    await clickByAria(m.host, '通知 太郎（課長） の役割編集を閉じる');
    await flush(20);
    assert.ok(document.activeElement === editorContainer, 'focus moved directly to remaining manager editor container');

    // Re-open role editor, save to show success notice containing contact name
    await clickByAria(m.host, '通知 太郎（課長） の役割を登録');
    await clickByText(m.host, '役割を保存');
    assert.match(m.host.textContent ?? '', /通知 太郎（課長）.*保存しました|役割を登録しました/);

    // invalidationRev clears stale notice immediately while reload is pending (R6-P2-04)
    holdReload = true;
    await m.rerender(React.createElement(RelationMapPanel, { mode: 'account', accountId: 'a1', refreshKey: 0, invalidationRev: 1 }));
    assert.equal(Boolean(m.host.querySelector('[role="status"][aria-live="polite"]')), false, 'success notice cleared during invalidation');
    holdReload = false;
    await act(async () => {
      pendingReload.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '通知 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '商談1', stage: 'proposal' }, { id: 'd2', name: '商談2', stage: 'proposal' }],
        selectedDeal: { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [], externalRoles: [],
      }));
    });
    await flush();

    // Open role draft, trigger switch_deal confirmation to d2, make d2 disappear on refresh -> confirmation cleared & draft kept (R6-P2-05)
    await clickByAria(m.host, '通知 太郎（課長） の役割を登録');
    await act(async () => { setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '残す役割メモ'); });
    await act(async () => { setNativeValue(m.host.querySelector('select') as HTMLSelectElement, 'd2'); });
    assert.match(m.host.textContent ?? '', /商談を切り替えますか/);
    deal2Visible = false;
    await m.rerender(React.createElement(RelationMapPanel, { mode: 'account', accountId: 'a1', refreshKey: 1, invalidationRev: 1 }));
    assert.equal(m.host.textContent?.includes('商談を切り替えますか'), false, 'pending switch_deal cancelled when target vanished');
    assert.equal((m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '残す役割メモ');
  } finally {
    await m.unmount();
  }
});

test('R9-P1-01: same-ID anonymization detected when newer Roles arrives before stale pre-anonymization Map', async () => {
  const staleMap = deferred<any>();
  let mapCalls = 0;
  let rolesCalls = 0;
  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rolesCalls += 1;
      if (rolesCalls === 1) return jsonResponse(500, { error: '一時障害' });
      return jsonResponse(200, {
        items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '匿名化済み担当者', contactTitle: '', role: 'evaluator', isPrimary: false, note: '' }],
        contactRolesToken: 'tok-2',
      });
    },
    map: async () => {
      mapCalls += 1;
      if (mapCalls === 1) return staleMap.promise;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '匿名化済み担当者', accountName: '他社', role: 'evaluator', isPrimary: false, note: '', anonymized: true }],
      });
    },
  });
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(10);
    await act(async () => { tabs[0].click(); });
    await flush(10);
    await clickByText(activePanel(m.host), '再試行');
    await flush(10);
    await act(async () => {
      staleMap.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '旧機密氏名', accountName: '他社', role: 'evaluator', isPrimary: false, note: '旧秘密メモ', anonymized: false }],
      }));
    });
    await flush(40);
    assert.ok(mapCalls >= 2, `stale same-ID Map must refetch (mapCalls=${mapCalls})`);
    await act(async () => { tabs[1].click(); });
    await flush();
    assert.equal(activePanel(m.host).textContent?.includes('旧機密氏名'), false, 'pre-anonymization name hidden after content-based reconciliation');
    assert.equal(activePanel(m.host).textContent?.includes('旧秘密メモ'), false, 'pre-anonymization note hidden after content-based reconciliation');
  } finally {
    await m.unmount();
  }
});

test('R9-P1-02: ordinary 422 -> contacts 500 -> retry 200 without c2 still propagates invalidation to Map and Roles', async () => {
  let contactsCall = 0;
  let mapGets = 0;
  let rolesGets = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '消失担当2', title: '', department: '', email: '', phone: '', anonymized: false },
        ]);
      }
      if (contactsCall === 2) return jsonResponse(500, { error: '一時障害' });
      return jsonResponse(200, [{ id: 'c1', name: '主担当1', title: '', department: '', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') { rolesGets += 1; return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' }); }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapGets += 1;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '主担当1', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
          ...(mapGets === 1 ? [{ id: 'c2', name: '消失担当2', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }] : []),
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(422, { error: '担当者が見つかりません' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    await act(async () => { setNativeValue(m.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m.host, '変更を保存');
    assert.match(m.host.textContent ?? '', /連絡先を読み込めませんでした/);
    const mapBeforeRetry = mapGets;
    const rolesBeforeRetry = rolesGets;
    await clickByText(m.host, '再試行');
    await flush(40);
    assert.ok(mapGets > mapBeforeRetry, 'Map invalidated after retry discovered vanished contact from prior ordinary 422');
    assert.ok(rolesGets > rolesBeforeRetry, 'Roles invalidated after retry discovered vanished contact from prior ordinary 422');
  } finally {
    await m.unmount();
  }
});

test('R9-P1-03, R9-P1-04 & R9-P3-02: SendEmailModal blocks submit on partial template apply, clears on same-ID email change, and resets templateId when cancelling pending render', async () => {
  let sendCalls = 0;
  let pendingRender: ReturnType<typeof deferred<any>> | null = null;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [{ id: 'tpl1', name: '挨拶', shared: true }] });
    if (method === 'POST' && path === '/api/email-templates/tpl1/render') {
      if (pendingRender) return pendingRender.promise;
      return jsonResponse(200, { subject: '生成件名', body: '生成本文' });
    }
    if (method === 'POST' && path === '/api/sync/send-email') {
      sendCalls += 1;
      return jsonResponse(200, { ok: true, provider: 'google', messageId: 'm1', recorded: true });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };
  const cA = { id: 'cA', name: '担当A', email: 'a@example.jp', anonymized: false };
  const cB = { id: 'cB', name: '担当B', email: 'b@example.jp', anonymized: false };
  const m = await mount(React.createElement(SendEmailModal, {
    dealId: 'd1', dealName: '商談1', contacts: [cA, cB], onClose: () => {}, onSent: () => {}, say: () => {},
  }));
  try {
    const contactSelect = () => m.host.querySelector('select[aria-label="担当者から選択"]') as HTMLSelectElement;
    const tplSelect = () => m.host.querySelector('select[aria-label="テンプレートを差し込む"]') as HTMLSelectElement;
    const emailInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    const subj = () => m.host.querySelector('input[aria-label="件名"]') as HTMLInputElement;
    const body = () => m.host.querySelector('textarea[aria-label="本文"]') as HTMLTextAreaElement;
    const submitBtn = () => m.host.querySelector('button[type="submit"]') as HTMLButtonElement;

    // 1. R9-P3-02: cancelling initial pending render via direct email edit resets templateId to ''
    pendingRender = deferred<any>();
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush(10);
    await act(async () => { setNativeValue(emailInput(), 'manual@example.jp'); });
    await act(async () => { pendingRender!.resolve(jsonResponse(200, { subject: '遅着', body: '遅着' })); });
    await flush();
    assert.equal(tplSelect().value, '', 'templateId reset when direct email edit cancels pending render');

    // 2. R9-P1-03: partial apply for B updates ONLY subject while bodyInvalidated keeps submit blocked!
    pendingRender = null;
    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    await act(async () => { setNativeValue(body(), 'A様向け本文＋手修正'); });
    await act(async () => { setNativeValue(contactSelect(), 'cB'); });
    await flush();
    assert.equal(submitBtn().disabled, true);
    pendingRender = deferred<any>();
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush(10);
    await act(async () => { setNativeValue(body(), 'A様向け本文＋さらに追記'); });
    await act(async () => { pendingRender!.resolve(jsonResponse(200, { subject: 'B様向け件名', body: 'B様向け本文' })); });
    await flush();
    assert.equal(subj().value, 'B様向け件名', 'untouched subject updated to B');
    assert.equal(body().value, 'A様向け本文＋さらに追記', 'edited body preserved');
    assert.equal(submitBtn().disabled, true, 'partial apply must NOT clear bodyInvalidated');
    await act(async () => { m.host.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    assert.equal(sendCalls, 0, 'send API must not be called while bodyInvalidated remains true');

    // 3. R9-P1-04: same contact ID email change clears auto-filled email and invalidates applied template
    await clickByText(m.host, '確認しました');
    pendingRender = null;
    await act(async () => { setNativeValue(contactSelect(), 'cA'); });
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush();
    assert.equal(emailInput().value, 'a@example.jp');
    assert.equal(subj().value, '生成件名');
    await m.rerender(React.createElement(SendEmailModal, {
      dealId: 'd1', dealName: '商談1', contacts: [{ ...cA, email: 'a-new@example.jp' }, cB], onClose: () => {}, onSent: () => {}, say: () => {},
    }));
    assert.equal(emailInput().value, '', 'auto-filled email cleared when same ID email changed');
    assert.equal(subj().value, '', 'generated subject cleared when same ID email changed');
  } finally {
    await m.unmount();
  }
});

test('R9-P2-01 & R9-P2-03: ContactRolesPanel preserves draft when same contact became registered on 409; DealDrawer clears verifyError on queued 200', async () => {
  // R9-P2-01
  let c2Registered = false;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      return jsonResponse(200, {
        items: c2Registered
          ? [{ id: 'r2', contactId: 'c2', contactName: '鈴木 花', contactTitle: '課長', role: 'evaluator', isPrimary: false, note: '' }]
          : [],
        contactRolesToken: c2Registered ? 'tok-2' : 'tok-1',
      });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      c2Registered = true;
      return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };
  const mRoles = await mount(React.createElement(ContactRolesPanel, {
    dealId: 'd1', contacts: [{ id: 'c2', name: '鈴木 花', title: '課長' }], onChanged: () => {},
  }));
  try {
    await act(async () => {
      setNativeValue(mRoles.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2');
      setNativeValue(mRoles.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '守りたいメモ');
    });
    await clickByText(mRoles.host, '登録');
    assert.match(mRoles.host.textContent ?? '', /登録済みのため保持した下書き（鈴木 花）/);
    assert.match(mRoles.host.textContent ?? '', /守りたいメモ/);
    await clickByText(mRoles.host, '下書きを破棄');
    assert.equal(mRoles.host.textContent?.includes('守りたいメモ'), false);
  } finally {
    await mRoles.unmount();
  }

  // R9-P2-03: queued verifyDealAccess hits transient 500 first, then queued 200 clears verifyError without wiping unsaved form input
  const firstVerify = deferred<any>();
  const secondVerify = deferred<any>();
  let dealGets = 0;
  fetchHandler = dealBaseRoutes({
    deal: async () => {
      dealGets += 1;
      if (dealGets === 1) return jsonResponse(200, mockDealDetail({ name: '初期商談' }));
      if (dealGets === 2) return firstVerify.promise;
      return secondVerify.promise;
    },
    roles: async () => jsonResponse(403, { error: '権限なし' }),
    map: async () => jsonResponse(403, { error: '権限なし' }),
  });
  const mVerify = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const nameInput = mVerify.host.querySelector('input[name="name"]') as HTMLInputElement;
    await act(async () => { setNativeValue(nameInput, '未保存の編集名'); });
    const tabs = [...mVerify.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(20);
    await act(async () => { firstVerify.resolve(jsonResponse(500, { error: '一時確認エラー' })); });
    await flush(20);
    assert.match(mVerify.host.textContent ?? '', /一時確認エラー/);
    await act(async () => { secondVerify.resolve(jsonResponse(200, mockDealDetail({ name: '初期商談' }))); });
    await flush(20);
    assert.equal(mVerify.host.textContent?.includes('一時確認エラー'), false, 'verifyError cleared after queued 200');
    assert.equal((mVerify.host.querySelector('input[name="name"]') as HTMLInputElement).value, '未保存の編集名', 'unsaved form edit preserved');
  } finally {
    await mVerify.unmount();
  }
});

test('R10-P1-01: ContactRolesPanel isolates preservedDraft from active form, hides during contactsUnavailable, and clears on anonymization without leaking to other contact POST', async () => {
  let c2Registered = false;
  const postBodies: any[] = [];
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      return jsonResponse(200, {
        items: c2Registered
          ? [{ id: 'r2', contactId: 'c2', contactName: '鈴木 花', contactTitle: '課長', role: 'evaluator', isPrimary: false, note: '' }]
          : [],
        contactRolesToken: c2Registered ? 'tok-2' : 'tok-1',
      });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      postBodies.push(body);
      if (!c2Registered) {
        c2Registered = true;
        return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
      }
      return jsonResponse(201, { id: 'r1', contactRolesToken: 'tok-3' });
    }
    return jsonResponse(404, { error: 'unexpected' });
  };
  const c1 = { id: 'c1', name: '佐藤 健', title: '部長', anonymized: false };
  const c2 = { id: 'c2', name: '鈴木 花', title: '課長', anonymized: false };
  const m = await mount(React.createElement(ContactRolesPanel, {
    dealId: 'd1', contacts: [c1, c2], onChanged: () => {},
  }));
  try {
    await act(async () => {
      setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2');
      setNativeValue(m.host.querySelector('select[aria-label="役割を選択"]') as HTMLSelectElement, 'champion');
      setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, 'A固有秘密メモ');
      (m.host.querySelector('input[type="checkbox"]') as HTMLInputElement).click();
    });
    await clickByText(m.host, '登録');
    assert.match(m.host.textContent ?? '', /登録済みのため保持した下書き（鈴木 花）/);
    // Active form inputs MUST be reset immediately
    assert.equal((m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '', 'active note reset after stashing');
    assert.equal((m.host.querySelector('input[type="checkbox"]') as HTMLInputElement).checked, false, 'active isPrimary reset after stashing');
    assert.equal((m.host.querySelector('select[aria-label="役割を選択"]') as HTMLSelectElement).value, 'influencer', 'active role reset after stashing');

    // contactsUnavailable hides preservedDraft
    await m.rerender(React.createElement(ContactRolesPanel, {
      dealId: 'd1', contacts: [c1, c2], contactsUnavailable: true, onChanged: () => {},
    }));
    assert.equal(m.host.textContent?.includes('A固有秘密メモ'), false, 'preservedDraft hidden while contactsUnavailable');
    await m.rerender(React.createElement(ContactRolesPanel, {
      dealId: 'd1', contacts: [c1, c2], contactsUnavailable: false, onChanged: () => {},
    }));
    assert.match(m.host.textContent ?? '', /A固有秘密メモ/);

    // Start draft on c1, discard preservedDraft -> c1 draft stays intact
    await act(async () => {
      setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c1');
      setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, 'B用メモ');
    });
    await clickByText(m.host, '下書きを破棄');
    assert.equal(m.host.textContent?.includes('A固有秘密メモ'), false);
    assert.equal((m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, 'B用メモ', 'discarding preservedDraft must not wipe new c1 draft');

    // Anonymize c2 and submit c1 -> POST body contains ZERO c2 fields
    await m.rerender(React.createElement(ContactRolesPanel, {
      dealId: 'd1', contacts: [c1, { ...c2, anonymized: true }], onChanged: () => {},
    }));
    await clickByText(m.host, '登録');
    assert.equal(postBodies.length, 2);
    assert.equal(postBodies[1].contactId, 'c1');
    assert.equal(postBodies[1].note, 'B用メモ');
    assert.equal(postBodies[1].isPrimary, false);
    assert.equal(postBodies[1].role, 'influencer');
  } finally {
    await m.unmount();
  }
});

test('R10-P1-02: two-phase cross-panel reconciliation refetches Map even when Roles started earlier (tick=1 < tick=2) with fresher anonymized data', async () => {
  let rolesCalls = 0;
  let mapCalls = 0;
  fetchHandler = dealBaseRoutes({
    contacts: async () => jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]),
    roles: async () => {
      rolesCalls += 1;
      return jsonResponse(200, {
        items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '匿名化済み担当者', contactTitle: '', role: 'evaluator', isPrimary: false, note: '' }],
        contactRolesToken: 'tok-2',
      });
    },
    map: async () => {
      mapCalls += 1;
      if (mapCalls === 1) {
        return jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [],
          externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '逆転旧機密氏名', accountName: '他社', role: 'evaluator', isPrimary: false, note: '逆転旧メモ', anonymized: false }],
        });
      }
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '匿名化済み担当者', accountName: '他社', role: 'evaluator', isPrimary: false, note: '', anonymized: true }],
      });
    },
  });
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(100);
    assert.ok(rolesCalls >= 2, `phase 1 refetched Roles (rolesCalls=${rolesCalls})`);
    assert.ok(mapCalls >= 2, `phase 2 refetched Map (mapCalls=${mapCalls})`);
    assert.equal(activePanel(m.host).textContent?.includes('逆転旧機密氏名'), false, 'stale Map name cleared via phase 2 refetch');
    assert.equal(activePanel(m.host).textContent?.includes('逆転旧メモ'), false, 'stale Map note cleared via phase 2 refetch');
  } finally {
    await m.unmount();
  }
});

test('R10-P1-03, R10-P1-04 & R10-P3-02: Map email change updates SendEmailModal, contacts 403 invalidates Map/Roles without loop, and contact vanish clears templateId', async () => {
  // R10-P1-03: Map returns updated email -> DealDrawer refreshes /contacts -> SendEmailModal clears stale old email
  let contactsCall = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      return jsonResponse(200, [{
        id: 'c1', name: 'メール 太郎', title: '課長', department: '営業',
        email: contactsCall === 1 ? 'old@example.jp' : 'new@example.jp',
        phone: '', anonymized: false,
      }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: 'メール 太郎', ownerId: 'u1', version: 1, anonymized: false, email: 'new@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mMail = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mMail.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(40);
    assert.ok(contactsCall >= 2, 'Map email change triggered DealDrawer /contacts refresh');
    await clickByText(mMail.host, 'メール送信');
    assert.equal((mMail.host.querySelector('input[type="email"]') as HTMLInputElement).value, 'new@example.jp', 'SendEmailModal uses refreshed email');
  } finally {
    await mMail.unmount();
  }

  // R10-P1-04: ordinary 422 -> /contacts 403 invalidates Map & Roles without looping
  let c403Call = 0;
  let map403Gets = 0;
  let roles403Gets = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      c403Call += 1;
      if (c403Call === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '旧ロール氏名', title: '', department: '', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '権限喪失2', title: '', department: '', email: '', phone: '', anonymized: false },
        ]);
      }
      return jsonResponse(403, { error: 'Contact.read 権限なし' });
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      roles403Gets += 1;
      return roles403Gets === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '旧ロール氏名', contactTitle: '', role: 'champion', isPrimary: false, note: '旧ロールメモ' }], contactRolesToken: 'tok-1' })
        : jsonResponse(403, { error: '権限なし' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      map403Gets += 1;
      return map403Gets === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [
            { id: 'c1', name: '旧ロール氏名', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
            { id: 'c2', name: '権限喪失2', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
          ],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '旧ロール氏名', contactTitle: '', role: 'champion', isPrimary: false, note: '旧ロールメモ', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(403, { error: '権限なし' });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(422, { error: '担当者無効' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m403 = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m403.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    assert.match(activePanel(m403.host).textContent ?? '', /旧ロール氏名/);
    await act(async () => { setNativeValue(m403.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m403.host, '変更を保存');
    await flush(120);
    assert.equal(m403.host.textContent?.includes('旧ロール氏名'), false, 'contacts 403 cleared stale Roles name');
    assert.equal(m403.host.textContent?.includes('旧ロールメモ'), false, 'contacts 403 cleared stale Roles note');
    assert.ok(map403Gets <= 3, `no infinite loop on contacts/map/roles 403 (map=${map403Gets})`);
    assert.ok(roles403Gets <= 3, `no infinite loop on contacts/map/roles 403 (roles=${roles403Gets})`);
  } finally {
    await m403.unmount();
  }

  // R10-P3-02: SendEmailModal initial pending template render interrupted by contact disappearing resets templateId
  const pendingInitTpl = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [{ id: 'tpl1', name: '挨拶', shared: true }] });
    if (method === 'POST' && path === '/api/email-templates/tpl1/render') return pendingInitTpl.promise;
    return jsonResponse(404, { error: 'unexpected' });
  };
  const cOne = { id: 'c1', name: '消える担当', email: 'gone@example.jp', anonymized: false };
  const mTpl = await mount(React.createElement(SendEmailModal, {
    dealId: 'd1', dealName: '商談1', contacts: [cOne], onClose: () => {}, onSent: () => {}, say: () => {},
  }));
  try {
    const tplSelect = () => mTpl.host.querySelector('select[aria-label="テンプレートを差し込む"]') as HTMLSelectElement;
    await act(async () => { setNativeValue(tplSelect(), 'tpl1'); });
    await flush(10);
    await mTpl.rerender(React.createElement(SendEmailModal, {
      dealId: 'd1', dealName: '商談1', contacts: [], onClose: () => {}, onSent: () => {}, say: () => {},
    }));
    assert.equal(tplSelect().value, '', 'templateId reset when contact disappears during initial pending render');
    await act(async () => { pendingInitTpl.resolve(jsonResponse(200, { subject: '遅着', body: '遅着' })); });
    await flush();
  } finally {
    await mTpl.unmount();
  }
});

test('R10-P2-01: RelationMapPanel keeps stale data hidden after 500 error while retry GET is pending', async () => {
  const retryDef = deferred<any>();
  let mapCall = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCall += 1;
      if (mapCall === 1) {
        return jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '旧表示 太郎', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '商談1', stage: 'proposal' }],
          selectedDeal: { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [], externalRoles: [],
        });
      }
      if (mapCall === 2) return jsonResponse(500, { error: '一時サーバー障害' });
      return retryDef.promise;
    }
    return jsonResponse(404, { error: 'unexpected' });
  };
  const m = await mount(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1', refreshKey: 0 }));
  try {
    assert.match(m.host.textContent ?? '', /旧表示 太郎/);
    await m.rerender(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1', refreshKey: 1 }));
    assert.equal(Boolean(m.host.querySelector('svg[role="img"]')), false, 'hidden after 500');
    await clickByText(m.host, '再試行');
    await flush(10);
    assert.equal(Boolean(m.host.querySelector('svg[role="img"]')), false, 'stale map must stay hidden while retry GET is pending');
    assert.equal(m.host.textContent?.includes('旧表示 太郎'), false, 'stale contact name must stay hidden while retry GET is pending');
    await act(async () => {
      retryDef.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '復帰後 太郎', ownerId: 'u1', version: 2, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '商談1', stage: 'proposal' }],
        selectedDeal: { id: 'd1', name: '商談1', stage: 'proposal', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [], externalRoles: [],
      }));
    });
    await flush();
    assert.match(m.host.textContent ?? '', /復帰後 太郎/);
    assert.equal(Boolean(m.host.querySelector('svg[role="img"]')), true);
  } finally {
    await m.unmount();
  }
});

test('R11-P1-01: FLS field omission in Map refreshes DealDrawer/SendEmailModal and AccountDrawer', async () => {
  // Part A: DealDrawer with ALREADY-OPEN SendEmailModal; Map omits email (FLS revoked)
  let dealContactsCall = 0;
  const secondContactsDef = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      dealContactsCall += 1;
      if (dealContactsCall === 1) {
        return jsonResponse(200, [{ id: 'c1', name: 'メール 太郎', title: '課長', department: '営業', email: 'old@example.jp', phone: '', anonymized: false }]);
      }
      return secondContactsDef.promise;
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        // email intentionally omitted (FLS Contact.email read revoked)
        contacts: [{ id: 'c1', name: 'メール 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mDeal = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    await clickByText(mDeal.host, 'メール送信');
    const toInput = () => mDeal.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'old@example.jp', 'SendEmailModal pre-filled old email');
    const tabs = [...mDeal.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(30);
    assert.ok(dealContactsCall >= 2, 'FLS email omission triggered DealDrawer /contacts refresh');
    assert.equal(toInput().value, '', 'stale email cleared immediately while /contacts refresh is pending');
    await act(async () => {
      secondContactsDef.resolve(jsonResponse(200, [{ id: 'c1', name: 'メール 太郎', title: '課長', department: '営業', anonymized: false }]));
    });
    await flush(20);
    assert.equal(toInput().value, '', 'old email does not return after /contacts resolves without email');
  } finally {
    await mDeal.unmount();
  }

  // Part B: AccountDrawer; Map omits phone & title -> AccountDrawer refreshes /accounts/:id
  let accountGets = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/accounts/a1') {
      accountGets += 1;
      return jsonResponse(200, {
        id: 'a1', name: '合成商社', industry: 'IT', website: '', phone: '', address: '', description: '',
        owner_id: 'u1', owner_name: '青木 陽', version: 1, can_edit: false,
        created_at: '2026-01-01', updated_at: '2026-01-01',
        contacts: accountGets === 1
          ? [{ id: 'c1', name: '権限 太郎', title: '部長', department: '営業', email: 'a@example.jp', phone: '03-1111-2222', mobile: '090-1111-2222' }]
          : [{ id: 'c1', name: '権限 太郎', department: '営業', email: 'a@example.jp' }],
        open_count: 0, open_amount: 0, stalled_count: 0,
      });
    }
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/custom-fields?objectType=account') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts/a1/hierarchy') {
      return jsonResponse(200, { account: { id: 'a1', name: '合成商社', industry: 'IT', parentAccountId: null }, parent: null, children: [], rollup: { descendantCount: 0, openCount: 0, openAmount: 0, wonCount: 0, wonAmount: 0 } });
    }
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts/a1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: false,
        // title & phone intentionally omitted (FLS revoked)
        contacts: [{ id: 'c1', name: '権限 太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', email: 'a@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [], selectedDeal: null, inAccountRoles: [], externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mAcc = await mount(React.createElement(AccountDrawer, { accountId: 'a1', open: () => {}, onClose: () => {} }));
  try {
    assert.match(mAcc.host.textContent ?? '', /03-1111-2222/);
    const tabs = [...mAcc.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(40);
    assert.ok(accountGets >= 2, `FLS title/phone omission triggered AccountDrawer reload (gets=${accountGets})`);
    assert.equal(mAcc.host.textContent?.includes('03-1111-2222'), false, 'revoked phone is gone after refresh');
    assert.equal(mAcc.host.textContent?.includes('部長'), false, 'revoked title is gone after refresh');
  } finally {
    await mAcc.unmount();
  }
});

test('R11-P1-02: dual invalidation hides stale Map when Roles refetch returns 500 and bounds permanent mismatch loops', async () => {
  // Part A: Roles refetch returns 500 while Map initially held stale pre-anonymization data
  let rolesCallsA = 0;
  let mapCallsA = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]);
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCallsA += 1;
      if (rolesCallsA === 1) {
        return jsonResponse(200, {
          items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '匿名化済み担当者', contactTitle: '', role: 'evaluator', isPrimary: false, note: '' }],
          contactRolesToken: 'tok-1',
        });
      }
      return jsonResponse(500, { error: 'Roles一時障害' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCallsA += 1;
      if (mapCallsA === 1) {
        return jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [],
          externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '旧氏名', accountName: '他社', role: 'evaluator', isPrimary: false, note: '旧メモ', anonymized: false }],
        });
      }
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '匿名化済み担当者', accountName: '他社', role: 'evaluator', isPrimary: false, note: '', anonymized: true }],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mA = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mA.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(80);
    assert.ok(rolesCallsA >= 2 && mapCallsA >= 2, `both panels refetched even when Roles returned 500 (roles=${rolesCallsA}, map=${mapCallsA})`);
    assert.equal(mA.host.textContent?.includes('旧氏名'), false, 'stale Map name cleared despite Roles 500');
    assert.equal(mA.host.textContent?.includes('旧メモ'), false, 'stale Map note cleared despite Roles 500');
    await act(async () => { tabs[0].click(); });
    await flush(20);
    assert.match(activePanel(mA.host).textContent ?? '', /再試行/, 'Roles shows retry button on 500');
    assert.equal(activePanel(mA.host).textContent?.includes('匿名化済み担当者'), false, 'Roles hides stale items on 500');
  } finally {
    await mA.unmount();
  }

  // Part B: Permanent fixed mismatch stops cleanly without infinite refetch loop
  let rolesCallsB = 0;
  let mapCallsB = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) return jsonResponse(200, [{ id: 'c1', name: '固定太郎', title: '', department: '', email: '', phone: '', anonymized: false }]);
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCallsB += 1;
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c1', contactName: '固定太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: 'A' }],
        contactRolesToken: 'tok-1',
      });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCallsB += 1;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '固定太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '固定太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: 'B', anonymized: false }],
        externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mB = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mB.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(120);
    assert.ok(rolesCallsB <= 3 && mapCallsB <= 3, `permanent mismatch must stop bounded (roles=${rolesCallsB}, map=${mapCallsB})`);
  } finally {
    await mB.unmount();
  }
});

test('R11-P1-03: fetchAux immediately invalidates Map/Roles/SendEmailModal on contacts 403 before slow /custom-fields resolves', async () => {
  let contactsCall = 0;
  let defsCall = 0;
  let rolesCalls = 0;
  let mapCalls = 0;
  const slowDefs = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [{ id: 'c1', name: '権限 太郎', title: '', department: '', email: 'mail@example.jp', phone: '', anonymized: false }]);
      }
      return jsonResponse(403, { error: 'Contact.read 権限なし' });
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') {
      defsCall += 1;
      return defsCall === 1 ? jsonResponse(200, []) : slowDefs.promise;
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCalls += 1;
      return rolesCalls === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '権限 太郎', contactTitle: '', contactDepartment: '', contactEmail: 'mail@example.jp', role: 'champion', isPrimary: false, note: '旧メモ' }], contactRolesToken: 'tok-1' })
        : jsonResponse(403, { error: '権限なし' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return mapCalls === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '権限 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: 'mail@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '権限 太郎', contactTitle: '', contactDepartment: '', contactEmail: 'mail@example.jp', role: 'champion', isPrimary: false, note: '旧メモ', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(403, { error: '権限なし' });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    await clickByText(m.host, 'メール送信');
    const toInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'mail@example.jp');
    // Trigger 409 -> 読み直す so fetchAux runs while /custom-fields stays pending
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '変更名'); });
    await clickByText(m.host, '変更を保存');
    await clickByText(m.host, '読み直す');
    await flush(50);
    const mailBtn = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.includes('メール送信')) as HTMLButtonElement;
    assert.equal(mailBtn.disabled, true, 'email send button disabled while reloading');
    assert.equal(toInput().value, '', 'SendEmailModal cleared before slow /custom-fields resolved');
    assert.ok(rolesCalls >= 2 && mapCalls >= 2, `Map & Roles invalidated before /custom-fields resolved (roles=${rolesCalls}, map=${mapCalls})`);
    assert.equal(m.host.textContent?.includes('旧メモ'), false, 'stale role note hidden before /custom-fields resolved');
    await act(async () => { slowDefs.resolve(jsonResponse(200, [])); });
    await flush(30);
    assert.equal(mailBtn.disabled, false, 'email send button re-enabled after reload finished');
  } finally {
    await m.unmount();
  }
});

test('R11-P1-04: Roles reload with updated or omitted contactEmail refreshes DealDrawer /contacts even when Map was never visited', async () => {
  let contactsCall = 0;
  let rolesCall = 0;
  let mapCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [{ id: 'c1', name: 'メール 太郎', title: '', department: '', email: 'old@example.jp', phone: '', anonymized: false }]);
      }
      if (contactsCall === 2) {
        return jsonResponse(200, [{ id: 'c1', name: 'メール 太郎', title: '', department: '', email: 'new@example.jp', phone: '', anonymized: false }]);
      }
      return jsonResponse(200, [{ id: 'c1', name: 'メール 太郎', title: '', department: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCall += 1;
      if (rolesCall === 1) {
        return jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: 'メール 太郎', contactTitle: '', contactDepartment: '', contactEmail: 'old@example.jp', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-1' });
      }
      if (rolesCall === 2) {
        return jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: 'メール 太郎', contactTitle: '', contactDepartment: '', contactEmail: 'new@example.jp', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-2' });
      }
      // contactEmail omitted (FLS revoked)
      return jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: 'メール 太郎', contactTitle: '', contactDepartment: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-3' });
    }
    if (method === 'DELETE' && path === '/api/deals/d1/contacts/c1') {
      return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return jsonResponse(404, { error: 'map must not be visited' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    await clickByText(m.host, 'メール送信');
    const toInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'old@example.jp');
    // Trigger 409 STALE_CONTACT_ROLES on Roles -> reload returns contactEmail: 'new@example.jp'
    await clickByText(m.host, '外す');
    await flush(40);
    assert.equal(mapCalls, 0, 'Map tab never visited');
    assert.ok(contactsCall >= 2, `Roles email change refreshed /contacts (calls=${contactsCall})`);
    assert.equal(toInput().value, '', 'open SendEmailModal cleared stale old email on Roles change');
    // Trigger second 409 -> reload omits contactEmail (FLS revoked)
    await clickByText(m.host, '外す');
    await flush(40);
    assert.ok(contactsCall >= 3, `Roles email omission refreshed /contacts (calls=${contactsCall})`);
    assert.equal(mapCalls, 0, 'Map tab still never visited');
  } finally {
    await m.unmount();
  }
});

test('R11-P2-01: ContactRolesPanel keeps multiple preservedDrafts across other POST success and auto-removes anonymized draft', async () => {
  let rolesGet = 0;
  let postCall = 0;
  const c1 = { id: 'c1', name: '佐藤 健', title: '部長', anonymized: false };
  const c2 = { id: 'c2', name: '鈴木 花', title: '課長', anonymized: false };
  const c3 = { id: 'c3', name: '高橋 誠', title: '主任', anonymized: false };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesGet += 1;
      const items: any[] = [];
      if (rolesGet >= 2) items.push({ id: 'r1', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'champion', isPrimary: false, note: '' });
      if (rolesGet >= 3) items.push({ id: 'r2', contactId: 'c2', contactName: '鈴木 花', contactTitle: '課長', role: 'evaluator', isPrimary: false, note: '' });
      if (rolesGet >= 4) items.push({ id: 'r3', contactId: 'c3', contactName: '高橋 誠', contactTitle: '主任', role: 'procurement', isPrimary: false, note: '' });
      return jsonResponse(200, { items, contactRolesToken: `tok-${rolesGet}` });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      postCall += 1;
      if (postCall === 1) return jsonResponse(409, { error: '登録済み', code: 'CONTACT_ROLE_EXISTS' });
      if (postCall === 2) return jsonResponse(201, { id: 'r2' });
      return jsonResponse(409, { error: '登録済み', code: 'CONTACT_ROLE_EXISTS' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: [c1, c2, c3], onChanged: () => {} }));
  try {
    const sel = () => m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement;
    const note = () => m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement;

    // c1 hits CONTACT_ROLE_EXISTS -> preserved
    await act(async () => {
      setNativeValue(sel(), 'c1');
      setNativeValue(note(), 'c1の保持メモ');
    });
    await clickByText(m.host, '登録');
    await flush(30);
    assert.match(m.host.textContent ?? '', /c1の保持メモ/);

    // c2 POST succeeds -> c1 preservedDraft MUST survive
    await act(async () => {
      setNativeValue(sel(), 'c2');
      setNativeValue(note(), 'c2新規登録');
    });
    await clickByText(m.host, '登録');
    await flush(30);
    assert.match(m.host.textContent ?? '', /c1の保持メモ/, 'c1 preservedDraft survives c2 registration success');

    // c3 hits CONTACT_ROLE_EXISTS -> both c1 and c3 preserved
    await act(async () => {
      setNativeValue(sel(), 'c3');
      setNativeValue(note(), 'c3の保持メモ');
    });
    await clickByText(m.host, '登録');
    await flush(30);
    assert.match(m.host.textContent ?? '', /c1の保持メモ/, 'c1 preservedDraft still present');
    assert.match(m.host.textContent ?? '', /c3の保持メモ/, 'c3 preservedDraft added without overwriting c1');

    // c1 becomes anonymized while stashed -> auto-removed without clicking discard; c3 remains
    await m.rerender(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: [{ ...c1, anonymized: true }, c2, c3], onChanged: () => {} }));
    await flush(20);
    assert.equal(m.host.textContent?.includes('c1の保持メモ'), false, 'anonymized c1 preservedDraft automatically removed');
    assert.match(m.host.textContent ?? '', /c3の保持メモ/, 'c3 preservedDraft remains');
  } finally {
    await m.unmount();
  }
});

test('R11-P2-02: losing canEditRoles alone on Map syncs Roles panel to read-only, clears dirty, and does not resurrect draft on restore', async () => {
  let rolesCalls = 0;
  let editableRestored = false;
  let closed = false;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [
        { id: 'c1', name: '登録済 太郎', title: '', department: '', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '候補 次郎', title: '', department: '', email: '', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCalls += 1;
      const items = [{ id: 'r1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: '同じメモ' }];
      if (rolesCalls === 1) return jsonResponse(200, { items, contactRolesToken: 'tok-1' });
      if (editableRestored) return jsonResponse(200, { items, contactRolesToken: 'tok-restored' });
      return jsonResponse(200, { items }); // read-only (no token)
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: false,
        contacts: [
          { id: 'c1', name: '登録済 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
          { id: 'c2', name: '候補 次郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: editableRestored
          ? { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-restored' }
          : { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: false },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: '同じメモ', anonymized: false }],
        externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => { closed = true; }, changed: () => {}, say: () => {} }));
  try {
    // Confirm Roles is initially editable and user starts a draft
    assert.equal(Boolean(m.host.querySelector('select[aria-label="関係者を選択"]')), true);
    await act(async () => {
      setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2');
      setNativeValue(m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '権限喪失前ドラフト');
    });
    // Switch to Map which has identical role items but canEditRoles: false
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(60);
    assert.ok(rolesCalls >= 2, `canEditRoles change triggered Roles refetch (calls=${rolesCalls})`);
    await act(async () => { tabs[0].click(); });
    await flush(20);
    assert.equal(Boolean(m.host.querySelector('select[aria-label="関係者を選択"]')), false, 'Roles add form hidden after read-only sync');
    assert.equal(
      [...activePanel(m.host).querySelectorAll('button')].some((b) => b.textContent?.trim() === '外す'),
      false,
      'Roles remove button hidden after read-only sync',
    );
    // Closing should proceed immediately with no discard confirmation (dirty cleared)
    const closeBtn = m.host.querySelector('button[aria-label="閉じる"]') as HTMLButtonElement;
    await act(async () => { closeBtn.click(); });
    await flush(10);
    assert.equal(closed, true, 'dirty cleared when Roles synced to read-only');
    assert.equal(m.host.textContent?.includes('破棄して閉じる'), false, 'no discard prompt shown');

    // Restore edit permission via DealDrawer reload -> Roles & Map refetch with token; discarded draft must NOT resurrect
    editableRestored = true;
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '再読込確認'); });
    await clickByText(m.host, '変更を保存');
    await clickByText(m.host, '読み直す');
    await flush(80);
    const restoredSel = m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement;
    const restoredNote = m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement;
    assert.equal(restoredSel.value, '', 'contact selection did not resurrect after permission restore');
    assert.equal(restoredNote.value, '', 'draft note did not resurrect after permission restore');
  } finally {
    await m.unmount();
  }
});

test('R12-P1-01: late Map with field drift still reconciles against Roles snapshot, and permanent mismatch halts both panels behind retry', async () => {
  // Part A: late Map has BOTH parent contact field drift (title changed) AND stale role; Roles refetch fails 500
  let rolesCallsA = 0;
  let mapCallsA = 0;
  const lateMapDef = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [{ id: 'c1', name: '同社 太郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCallsA += 1;
      if (rolesCallsA === 1) {
        return jsonResponse(200, {
          items: [{ id: 'r-ext', contactId: 'c-ext-1', contactName: '匿名化済み担当者', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'evaluator', isPrimary: false, note: '' }],
          contactRolesToken: 'tok-1',
        });
      }
      return jsonResponse(500, { error: 'Roles一時障害' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCallsA += 1;
      if (mapCallsA === 1) return lateMapDef.promise;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '匿名化済み担当者', accountName: '他社', role: 'evaluator', isPrimary: false, note: '', anonymized: true }],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mA = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mA.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(20);
    // Resolve late Map with BOTH FLS title omission (data_changed!) AND stale pre-anonymization external role
    await act(async () => {
      lateMapDef.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '同社 太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [],
        externalRoles: [{ id: 'r-ext', dealId: 'd1', contactId: 'c-ext-1', contactName: '遅着旧氏名', accountName: '他社', role: 'evaluator', isPrimary: false, note: '遅着旧メモ', anonymized: false }],
      }));
    });
    await flush(80);
    assert.ok(mapCallsA >= 2, `late Map with field drift still reconciled and refetched (mapCalls=${mapCallsA})`);
    assert.equal(mA.host.textContent?.includes('遅着旧氏名'), false, 'stale Map name cleared');
    assert.equal(mA.host.textContent?.includes('遅着旧メモ'), false, 'stale Map note cleared');
  } finally {
    await mA.unmount();
  }

  // Part B: Permanent mismatch halts both panels behind retry, stays blocked when retry hits 500 or deal GET hits 500, and converges once server agrees
  let converged = false;
  let rolesFailOnRetry = false;
  let mapReturn403 = false;
  let dealFail500 = false;
  let rolesCallsB = 0;
  let mapCallsB = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') {
      return dealFail500 ? jsonResponse(500, { error: '商談GET障害' }) : jsonResponse(200, mockDealDetail({ version: 1 }));
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [
        { id: 'c1', name: '固定太郎', title: '', department: '', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '候補次郎', title: '', department: '', email: '', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCallsB += 1;
      if (rolesFailOnRetry) return jsonResponse(500, { error: 'Roles再試行500' });
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c1', contactName: '固定太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: converged ? '一致メモ' : '不一致A' }],
        contactRolesToken: 'tok-1',
      });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCallsB += 1;
      if (mapReturn403) return jsonResponse(403, { error: 'マップ閲覧権限なし' });
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '固定太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
          { id: 'c2', name: '候補次郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '固定太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: converged ? '一致メモ' : '不一致B', anonymized: false }],
        externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mB = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mB.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(120);
    assert.ok(rolesCallsB <= 3 && mapCallsB <= 3, `bounded retries (roles=${rolesCallsB}, map=${mapCallsB})`);
    assert.equal(Boolean(mB.host.querySelector('svg[role="img"]')), false, 'Map stays hidden while mismatch is halted');
    assert.equal(activePanel(mB.host).textContent?.includes('不一致B'), false, 'Map conflicting note hidden');
    assert.match(activePanel(mB.host).textContent ?? '', /一致しないため/);
    await act(async () => { tabs[0].click(); });
    await flush(20);
    assert.equal(activePanel(mB.host).textContent?.includes('不一致A'), false, 'Roles conflicting note hidden');
    assert.equal(Boolean(activePanel(mB.host).querySelector('select[aria-label="関係者を選択"]')), false, 'Roles add form hidden while halted (even with unregistered c2)');
    assert.equal([...activePanel(mB.host).querySelectorAll('button')].some((b) => b.textContent?.trim() === '外す'), false, 'Roles remove button hidden while halted');
    // Retry where Roles returns 500 and Map returns stale 200 -> BOTH MUST STAY BLOCKED
    rolesFailOnRetry = true;
    await clickByText(activePanel(mB.host), '再試行');
    await flush(80);
    assert.match(activePanel(mB.host).textContent ?? '', /一致しないため/, 'Roles stays blocked when retry hits 500');
    await act(async () => { tabs[1].click(); });
    await flush(20);
    assert.equal(Boolean(activePanel(mB.host).querySelector('svg[role="img"]')), false, 'Map stays hidden when Roles retry returned 500');
    assert.equal(activePanel(mB.host).textContent?.includes('不一致B'), false, 'Map stale note stays hidden when Roles retry returned 500');
    // Deal reload returning 500 while blocked must keep both panels blocked
    await act(async () => { tabs[0].click(); });
    await flush(10);
    dealFail500 = true;
    await act(async () => { setNativeValue(mB.host.querySelector('input[name="name"]') as HTMLInputElement, '再読込失敗確認'); });
    await clickByText(mB.host, '変更を保存');
    await clickByText(mB.host, '読み直す');
    await flush(40);
    assert.match(activePanel(mB.host).textContent ?? '', /一致しないため/, 'blocked state survives failed deal reload 500');
    // Retry where Map returns 403 and Roles returns 200 -> Roles MUST STAY BLOCKED (R14-P1-01)
    dealFail500 = false;
    rolesFailOnRetry = false;
    mapReturn403 = true;
    await clickByText(activePanel(mB.host), '再試行');
    await flush(80);
    assert.match(activePanel(mB.host).textContent ?? '', /一致しないため/, 'Roles stays blocked when retry hits Map 403');
    assert.equal(activePanel(mB.host).textContent?.includes('不一致A'), false, 'Roles conflicting note stays hidden when Map retry returned 403');
    assert.equal(Boolean(activePanel(mB.host).querySelector('select[aria-label="関係者を選択"]')), false, 'Roles add form stays hidden when Map retry returned 403');
    // Server converges & Map access restored -> clicking 再試行 retries Map too and recovers both panels
    mapReturn403 = false;
    converged = true;
    await clickByText(activePanel(mB.host), '再試行');
    await flush(80);
    assert.match(activePanel(mB.host).textContent ?? '', /一致メモ/, 'Roles recovered after retry');
    await act(async () => { tabs[1].click(); });
    await flush(20);
    assert.equal(Boolean(activePanel(mB.host).querySelector('svg[role="img"]')), true, 'Map recovered after retry');
    assert.match(activePanel(mB.host).textContent ?? '', /一致メモ/, 'Map shows converged note');
  } finally {
    await mB.unmount();
  }
});

test('R12-P1-02: Roles reload dropping a previously seen contact refreshes /contacts and clears SendEmailModal even after failed deal reload 500', async () => {
  let dealGetCall = 0;
  let contactsCall = 0;
  let rolesCall = 0;
  let mapCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') {
      dealGetCall += 1;
      return dealGetCall === 2
        ? jsonResponse(500, { error: '商談再読込500' })
        : jsonResponse(200, mockDealDetail({ version: 1 }));
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '消失 太郎', title: '', department: '', email: 'gone@example.jp', phone: '', anonymized: false },
          { id: 'c2', name: '残留 花子', title: '', department: '', email: 'stay@example.jp', phone: '', anonymized: false },
        ]);
      }
      return jsonResponse(200, [
        { id: 'c2', name: '残留 花子', title: '', department: '', email: 'stay@example.jp', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCall += 1;
      if (rolesCall === 1) {
        return jsonResponse(200, {
          items: [
            { id: 'r1', contactId: 'c1', contactName: '消失 太郎', contactTitle: '', contactDepartment: '', contactEmail: 'gone@example.jp', role: 'champion', isPrimary: true, note: '' },
            { id: 'r2', contactId: 'c2', contactName: '残留 花子', contactTitle: '', contactDepartment: '', contactEmail: 'stay@example.jp', role: 'evaluator', isPrimary: false, note: '' },
          ],
          contactRolesToken: 'tok-1',
        });
      }
      // c1 disappeared from Roles response; c2 has identical fields
      return jsonResponse(200, {
        items: [
          { id: 'r2', contactId: 'c2', contactName: '残留 花子', contactTitle: '', contactDepartment: '', contactEmail: 'stay@example.jp', role: 'evaluator', isPrimary: false, note: '' },
        ],
        contactRolesToken: 'tok-2',
      });
    }
    if (method === 'DELETE' && path === '/api/deals/d1/contacts/c2') return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return jsonResponse(404, { error: 'map must not be visited' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    await clickByText(m.host, 'メール送信');
    const toInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'gone@example.jp');
    // Trigger failed deal GET 500 reload before Roles 409 reload drops c1
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '再読込失敗テスト'); });
    await clickByText(m.host, '変更を保存');
    await clickByText(m.host, '読み直す');
    await flush(30);
    const removeBtns = [...m.host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '外す');
    await act(async () => { removeBtns[1].click(); });
    await flush(50);
    assert.equal(mapCalls, 0, 'Map never visited');
    assert.ok(contactsCall >= 2, `disappeared role contact triggered /contacts refresh after failed deal reload (calls=${contactsCall})`);
    assert.equal(toInput().value, '', 'SendEmailModal cleared disappeared contact email');
  } finally {
    await m.unmount();
  }
});

test('R12-P1-03: RelationMapPanel success notice updates dynamically when reload omits title and department via FLS', async () => {
  let mapCall = 0;
  fetchHandler = async (method, path) => {
    if (method === 'PUT' && path === '/api/contacts/c1/reports-to') return jsonResponse(200, { id: 'c1', version: 2, reportsToContactId: null });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCall += 1;
      if (mapCall === 1) {
        return jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [
            { id: 'c1', name: '佐藤 健', title: '部長', department: '営業部', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: 'c2', reportsToStatus: 'active' },
            { id: 'c2', name: '高橋 誠', title: '本部長', department: '営業部', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
          ],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [], externalRoles: [],
        });
      }
      // Reload omits title & department (FLS revoked)
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '佐藤 健', ownerId: 'u1', version: 2, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
          { id: 'c2', name: '高橋 誠', ownerId: 'u1', version: 1, anonymized: false, reportsToContactId: null, reportsToStatus: 'none' },
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [], externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(RelationMapPanel, { mode: 'deal', dealId: 'd1', refreshKey: 0 }));
  try {
    const editBtn = [...m.host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('佐藤 健') && b.textContent?.includes('上司')) as HTMLButtonElement;
    await act(async () => { editBtn.click(); });
    await flush(10);
    const mgrSel = m.host.querySelector('select') as HTMLSelectElement;
    await act(async () => { setNativeValue(mgrSel, ''); });
    await clickByText(m.host, '上司を保存');
    await flush(40);
    const statusText = m.host.querySelector('[role="status"][aria-live="polite"]')?.textContent ?? '';
    assert.equal(statusText, '佐藤 健 の上司を更新しました。', 'notice drops FLS-revoked title/department after reload');
    assert.equal(statusText.includes('部長'), false, 'notice must not leak revoked title');
    assert.equal(statusText.includes('営業部'), false, 'notice must not leak revoked department');
  } finally {
    await m.unmount();
  }
});

test('R12-P1-04: fetchAux 200 with anonymization/FLS omission invalidates SendEmailModal, Map, and Roles before slow /custom-fields resolves', async () => {
  let contactsCall = 0;
  let defsCall = 0;
  let rolesCalls = 0;
  let mapCalls = 0;
  const slowDefs = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [{ id: 'c1', name: '対象 太郎', title: '部長', department: '営業', email: 'old@example.jp', phone: '', anonymized: false }]);
      }
      // 200 response with email omitted and anonymized: true
      return jsonResponse(200, [{ id: 'c1', name: '匿名化済み担当者', title: '', department: '', phone: '', anonymized: true }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') {
      defsCall += 1;
      return defsCall === 1 ? jsonResponse(200, []) : slowDefs.promise;
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCalls += 1;
      return rolesCalls === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '対象 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: 'old@example.jp', role: 'champion', isPrimary: false, note: '旧メモ' }], contactRolesToken: 'tok-1' })
        : jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '匿名化済み担当者', contactTitle: '', contactDepartment: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-2' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return mapCalls === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '対象 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', email: 'old@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '対象 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: 'old@example.jp', role: 'champion', isPrimary: false, note: '旧メモ', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '匿名化済み担当者', ownerId: 'u1', version: 2, anonymized: true, reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '匿名化済み担当者', role: 'champion', isPrimary: false, note: '', anonymized: true }],
          externalRoles: [],
        });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    await clickByText(m.host, 'メール送信');
    const toInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'old@example.jp');
    await act(async () => { setNativeValue(m.host.querySelector('input[name="name"]') as HTMLInputElement, '変更名'); });
    await clickByText(m.host, '変更を保存');
    await clickByText(m.host, '読み直す');
    await flush(50);
    assert.equal(toInput().value, '', 'SendEmailModal cleared before slow /custom-fields resolved');
    assert.ok(rolesCalls >= 2 && mapCalls >= 2, `Map & Roles invalidated immediately on 200 drift (roles=${rolesCalls}, map=${mapCalls})`);
    assert.equal(m.host.textContent?.includes('旧メモ'), false, 'stale role note hidden before /custom-fields resolved');
    const rolesBeforeDefs = rolesCalls;
    const mapBeforeDefs = mapCalls;
    await act(async () => { slowDefs.resolve(jsonResponse(200, [])); });
    await flush(30);
    assert.equal(rolesCalls, rolesBeforeDefs, 'no redundant Roles GET after slow /custom-fields resolves');
    assert.equal(mapCalls, mapBeforeDefs, 'no redundant Map GET after slow /custom-fields resolves');
    assert.equal(toInput().value, '', 'old email does not resurrect after slow /custom-fields resolves');
  } finally {
    await m.unmount();
  }

  // Sub-case: FLS-only omission (contact NOT anonymized, only email omitted) in early 200
  let flsContactsCall = 0;
  let flsDefsCall = 0;
  let flsRolesCall = 0;
  let flsMapCall = 0;
  const flsSlowDefs = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      flsContactsCall += 1;
      return flsContactsCall === 1
        ? jsonResponse(200, [{ id: 'c1', name: '閲覧制限 太郎', title: '部長', department: '営業', email: 'secret@example.jp', phone: '', anonymized: false }])
        : jsonResponse(200, [{ id: 'c1', name: '閲覧制限 太郎', title: '部長', department: '営業', phone: '', anonymized: false }]); // email omitted only
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') {
      flsDefsCall += 1;
      return flsDefsCall === 1 ? jsonResponse(200, []) : flsSlowDefs.promise;
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      flsRolesCall += 1;
      return flsRolesCall === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '閲覧制限 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: 'secret@example.jp', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-1' })
        : jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '閲覧制限 太郎', contactTitle: '部長', contactDepartment: '営業', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-2' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      flsMapCall += 1;
      return flsMapCall === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '閲覧制限 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', email: 'secret@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '閲覧制限 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: 'secret@example.jp', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '閲覧制限 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '閲覧制限 太郎', contactTitle: '部長', contactDepartment: '営業', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mFls = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mFls.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    await clickByText(mFls.host, 'メール送信');
    const toInput = () => mFls.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'secret@example.jp');
    await act(async () => { setNativeValue(mFls.host.querySelector('input[name="name"]') as HTMLInputElement, 'FLS変更名'); });
    await clickByText(mFls.host, '変更を保存');
    await clickByText(mFls.host, '読み直す');
    await flush(50);
    assert.equal(toInput().value, '', 'FLS-only email omission cleared SendEmailModal before /custom-fields resolved');
    assert.ok(flsRolesCall >= 2 && flsMapCall >= 2, `FLS-only omission invalidated Roles & Map immediately (roles=${flsRolesCall}, map=${flsMapCall})`);
    const rCount = flsRolesCall;
    const mCount = flsMapCall;
    await act(async () => { flsSlowDefs.resolve(jsonResponse(200, [])); });
    await flush(30);
    assert.equal(flsRolesCall, rCount, 'no redundant Roles GET after /custom-fields resolved (FLS-only)');
    assert.equal(flsMapCall, mCount, 'no redundant Map GET after /custom-fields resolved (FLS-only)');
    assert.equal(toInput().value, '', 'revoked email does not resurrect');
  } finally {
    await mFls.unmount();
  }

  // Sub-case (R14-P2-01): early 200 drift hits fixed mismatch 'blocked' BEFORE slow /custom-fields resolves -> resolving /custom-fields must keep 'blocked' & retry button
  let bContacts = 0;
  let bDefs = 0;
  const bSlowDefs = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      bContacts += 1;
      return bContacts === 1
        ? jsonResponse(200, [{ id: 'c1', name: '固定太郎', title: '部長', department: '営業', email: '', phone: '', anonymized: false }])
        : jsonResponse(200, [{ id: 'c1', name: '固定太郎', department: '営業', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') {
      bDefs += 1;
      return bDefs === 1 ? jsonResponse(200, []) : bSlowDefs.promise;
    }
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c1', contactName: '固定太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '固定A' }],
        contactRolesToken: 'tok-1',
      });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '固定太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '固定太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '固定B', anonymized: false }],
        externalRoles: [],
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(409, { error: '競合' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mBlk = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mBlk.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(80);
    await act(async () => { tabs[0].click(); });
    await flush(20);
    await act(async () => { setNativeValue(mBlk.host.querySelector('input[name="name"]') as HTMLInputElement, '遅延補助確認'); });
    await clickByText(mBlk.host, '変更を保存');
    await clickByText(mBlk.host, '読み直す');
    await flush(100);
    assert.match(activePanel(mBlk.host).textContent ?? '', /一致しないため/, 'blocked before slow /custom-fields resolves');
    await act(async () => { bSlowDefs.resolve(jsonResponse(200, [])); });
    await flush(40);
    assert.match(activePanel(mBlk.host).textContent ?? '', /一致しないため/, 'blocked preserved after slow /custom-fields resolves (not overwritten to reconciling)');
    assert.equal([...activePanel(mBlk.host).querySelectorAll('button')].some((b) => b.textContent?.trim() === '再試行'), true, 'retry button remains available');
  } finally {
    await mBlk.unmount();
  }
});

test('R12-P2-01: ContactRolesPanel keeps c1 preservedDraft and dirty=true when POST for c2 returns 404', async () => {
  let rolesGet = 0;
  let postCall = 0;
  let latestDirty = false;
  const c1 = { id: 'c1', name: '佐藤 健', title: '部長', anonymized: false };
  const c2 = { id: 'c2', name: '鈴木 花', title: '課長', anonymized: false };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesGet += 1;
      const items = rolesGet >= 2
        ? [{ id: 'r1', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'champion', isPrimary: false, note: '' }]
        : [];
      return jsonResponse(200, { items, contactRolesToken: `tok-${rolesGet}` });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      postCall += 1;
      if (postCall === 1) return jsonResponse(409, { error: '登録済み', code: 'CONTACT_ROLE_EXISTS' });
      return jsonResponse(404, { error: '対象担当者が見つかりません' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(ContactRolesPanel, {
    dealId: 'd1', contacts: [c1, c2], onChanged: () => {}, onDirtyChange: (d) => { latestDirty = d; },
  }));
  try {
    const sel = () => m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement;
    const note = () => m.host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement;
    await act(async () => {
      setNativeValue(sel(), 'c1');
      setNativeValue(note(), 'c1の保持メモ');
    });
    await clickByText(m.host, '登録');
    await flush(30);
    assert.match(m.host.textContent ?? '', /c1の保持メモ/);
    assert.equal(latestDirty, true);

    await act(async () => {
      setNativeValue(sel(), 'c2');
      setNativeValue(note(), 'c2は404になる');
    });
    await clickByText(m.host, '登録');
    await flush(30);
    assert.match(m.host.textContent ?? '', /c1の保持メモ/, 'c1 preservedDraft survives c2 POST 404');
    assert.equal(sel().value, '', 'c2 selection reset after POST 404');
    assert.equal(note().value, '', 'c2 note input cleared after POST 404');
    assert.equal(latestDirty, true, 'dirty stays true because c1 preservedDraft still exists');
  } finally {
    await m.unmount();
  }
});

test('R13-P1-03: refreshContactsOnly 200 with FLS title omission after 500 retry invalidates Roles and Map', async () => {
  let contactsCall = 0;
  let rolesCalls = 0;
  let mapCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ primary_contact_id: 'c1', version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      if (contactsCall === 1) {
        return jsonResponse(200, [
          { id: 'c1', name: '役職 太郎', title: '部長', department: '営業', email: '', phone: '', anonymized: false },
          { id: 'c2', name: '切替 次郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false },
        ]);
      }
      if (contactsCall === 2) return jsonResponse(500, { error: '一時障害' });
      // Retry 200: c1 still visible and non-anonymized, ONLY title omitted by FLS
      return jsonResponse(200, [
        { id: 'c1', name: '役職 太郎', department: '営業', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '切替 次郎', title: '課長', department: '営業', email: '', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCalls += 1;
      return rolesCalls === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '役職 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-1' })
        : jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '役職 太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-2' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return mapCalls === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [
            { id: 'c1', name: '役職 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' },
            { id: 'c2', name: '切替 次郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' },
          ],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '役職 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [
            { id: 'c1', name: '役職 太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' },
            { id: 'c2', name: '切替 次郎', ownerId: 'u1', version: 1, anonymized: false, title: '課長', department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' },
          ],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '役職 太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        });
    }
    if (method === 'PATCH' && path === '/api/deals/d1') return jsonResponse(422, { error: '担当者無効' });
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    assert.match(activePanel(m.host).textContent ?? '', /部長/);
    // Trigger 422 -> /contacts 500 -> manual 再試行 -> /contacts 200 omitting c1.title
    await act(async () => { setNativeValue(m.host.querySelector('select[name="primaryContactId"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m.host, '変更を保存');
    await flush(30);
    await clickByText(activePanel(m.host), '再試行');
    await flush(60);
    assert.ok(rolesCalls >= 2 && mapCalls >= 2, `refreshContactsOnly FLS omission invalidated Roles & Map (roles=${rolesCalls}, map=${mapCalls})`);
    assert.equal(activePanel(m.host).textContent?.includes('部長'), false, 'revoked title removed from Roles after refreshContactsOnly retry');
  } finally {
    await m.unmount();
  }

  // Sub-case (R14-P1-02): initial /contacts fails 500 while Roles & Map succeed with '部長', then first-ever 200 omits title
  let iContacts = 0;
  let iRoles = 0;
  let iMap = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      iContacts += 1;
      if (iContacts === 1) return jsonResponse(500, { error: '初回連絡先障害' });
      return jsonResponse(200, [{ id: 'c1', name: '初回 太郎', department: '営業', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      iRoles += 1;
      return iRoles === 1
        ? jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '初回 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-1' })
        : jsonResponse(200, { items: [{ id: 'r1', contactId: 'c1', contactName: '初回 太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '' }], contactRolesToken: 'tok-2' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      iMap += 1;
      return iMap === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '初回 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-1' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '初回 太郎', contactTitle: '部長', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        })
        : jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
          contacts: [{ id: 'c1', name: '初回 太郎', ownerId: 'u1', version: 1, anonymized: false, department: '営業', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
          selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
          inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '初回 太郎', contactDepartment: '営業', contactEmail: '', role: 'champion', isPrimary: false, note: '', anonymized: false }],
          externalRoles: [],
        });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mInit = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mInit.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush();
    await act(async () => { tabs[0].click(); });
    await flush();
    assert.match(activePanel(mInit.host).textContent ?? '', /部長/, 'Roles initially loaded old title while /contacts failed 500');
    await clickByText(activePanel(mInit.host), '再試行');
    await flush(60);
    assert.ok(iRoles >= 2 && iMap >= 2, `first valid /contacts 200 after initial 500 re-verified Roles & Map (roles=${iRoles}, map=${iMap})`);
    assert.equal(activePanel(mInit.host).textContent?.includes('部長'), false, 'revoked title removed after initial /contacts recovery');
  } finally {
    await mInit.unmount();
  }
});

test('R13-P1-04: Roles POST 404 after Map already returned 403 still refreshes /contacts and clears SendEmailModal without looping Map', async () => {
  let contactsCall = 0;
  let mapCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      contactsCall += 1;
      return contactsCall <= 2
        ? jsonResponse(200, [
          { id: 'c1', name: '残留 太郎', title: '', department: '', email: 'stay@example.jp', phone: '', anonymized: false },
          { id: 'c2', name: '不可視 次郎', title: '', department: '', email: 'b@example.jp', phone: '', anonymized: false },
        ])
        : jsonResponse(200, [
          { id: 'c1', name: '残留 太郎', title: '', department: '', email: 'stay@example.jp', phone: '', anonymized: false },
        ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') return jsonResponse(200, { items: [], contactRolesToken: 'tok-1' });
    if (method === 'POST' && path === '/api/deals/d1/contacts') return jsonResponse(404, { error: '担当者が見つかりません' });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/sync/connections') return jsonResponse(200, { items: [{ id: 'conn1', provider: 'google', accountEmail: 'sender@example.jp', enabled: true, hasToken: true }] });
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      return jsonResponse(403, { error: '取引先閲覧権限なし' });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(30);
    assert.equal(mapCalls, 1, 'Map returned 403 once');
    await act(async () => { tabs[0].click(); });
    await flush(20);
    await clickByText(m.host, 'メール送信');
    const recipientSelect = m.host.querySelector('select[aria-label="担当者から選択"]') as HTMLSelectElement | null;
    assert.ok(recipientSelect, 'SendEmailModal recipient select must exist');
    await act(async () => { setNativeValue(recipientSelect, 'c2'); });
    const toInput = () => m.host.querySelector('input[type="email"]') as HTMLInputElement;
    assert.equal(toInput().value, 'b@example.jp', 'c2 email populated before Roles POST 404');
    const callsBeforePost = contactsCall;
    await act(async () => { setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m.host, '登録');
    await flush(50);
    assert.ok(contactsCall > callsBeforePost, `Roles POST 404 refreshed /contacts despite Map 403 (before=${callsBeforePost}, after=${contactsCall})`);
    assert.equal(toInput().value, '', 'SendEmailModal cleared unavailable c2 email');
    assert.equal([...recipientSelect.options].some((o) => o.value === 'c2'), false, 'unavailable c2 removed from SendEmailModal options');
    assert.equal(mapCalls, 1, 'Map did not loop after Roles POST 404');
  } finally {
    await m.unmount();
  }
});

test('R13-P2-01: Roles POST and DELETE success each trigger only one Map GET with zero spurious mismatch invalidation', async () => {
  let hasC2 = false;
  let rolesCalls = 0;
  let mapCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [
        { id: 'c1', name: '登録済 太郎', title: '', department: '', email: '', phone: '', anonymized: false },
        { id: 'c2', name: '新規 花子', title: '', department: '', email: '', phone: '', anonymized: false },
      ]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      rolesCalls += 1;
      const items = [
        { id: 'r1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: '' },
        ...(hasC2 ? [{ id: 'r2', contactId: 'c2', contactName: '新規 花子', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'evaluator', isPrimary: false, note: '' }] : []),
      ];
      return jsonResponse(200, { items, contactRolesToken: `tok-${hasC2 ? '2' : '1'}` });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      hasC2 = true;
      return jsonResponse(201, { id: 'r2' });
    }
    if (method === 'DELETE' && path === '/api/deals/d1/contacts/c2') {
      hasC2 = false;
      return jsonResponse(200, { ok: true });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mapCalls += 1;
      const inAccountRoles = [
        { id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: '', anonymized: false },
        ...(hasC2 ? [{ id: 'r2', dealId: 'd1', contactId: 'c2', contactName: '新規 花子', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'evaluator', isPrimary: false, note: '', anonymized: false }] : []),
      ];
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [
          { id: 'c1', name: '登録済 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
          { id: 'c2', name: '新規 花子', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' },
        ],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: `tok-${hasC2 ? '2' : '1'}` },
        inAccountRoles,
        externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(30);
    await act(async () => { tabs[0].click(); });
    await flush(20);
    assert.equal(rolesCalls, 1);
    assert.equal(mapCalls, 1);

    await act(async () => { setNativeValue(m.host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2'); });
    await clickByText(m.host, '登録');
    await flush(50);
    assert.equal(rolesCalls, 2, `POST success triggers exactly 1 Roles reload (got ${rolesCalls})`);
    assert.equal(mapCalls, 2, `POST success triggers exactly 1 Map reload (got ${mapCalls})`);

    const removeBtns = [...activePanel(m.host).querySelectorAll('button')].filter((b) => b.textContent?.trim() === '外す');
    await act(async () => { removeBtns[1].click(); });
    await flush(50);
    assert.equal(rolesCalls, 3, `DELETE success triggers exactly 1 Roles reload (got ${rolesCalls})`);
    assert.equal(mapCalls, 3, `DELETE success triggers exactly 1 Map reload (got ${mapCalls})`);
  } finally {
    await m.unmount();
  }

  // Sub-case (R14-P2-02): Map-origin PATCH where Roles GET completes BEFORE Map's deferred post-write GET -> zero spurious mismatch or extra GET
  let mapNote = '更新前メモ';
  let mRolesCalls = 0;
  let mMapCalls = 0;
  const deferredPostWriteMap = deferred<any>();
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1') return jsonResponse(200, mockDealDetail({ version: 1 }));
    if (method === 'GET' && path.startsWith('/api/contacts?')) {
      return jsonResponse(200, [{ id: 'c1', name: '登録済 太郎', title: '', department: '', email: '', phone: '', anonymized: false }]);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=deal') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/checklist') return jsonResponse(200, { dealId: 'd1', stage: 'discovery', stageLabel: 'ヒアリング', pipelineId: null, items: [], completedCount: 0, totalCount: 0 });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      mRolesCalls += 1;
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: mapNote }],
        contactRolesToken: `tok-${mRolesCalls}`,
      });
    }
    if (method === 'PATCH' && path === '/api/deals/d1/contacts/c1') {
      mapNote = '更新後メモ';
      return jsonResponse(200, { id: 'r1' });
    }
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/users') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/assistant/status') return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path === '/api/proposals/availability') return jsonResponse(200, { available: false });
    if (method === 'GET' && path === '/api/deals/d1/proposals') return jsonResponse(200, { dealId: 'd1', version: 1, currentValues: { next_step: '元の次の一手', next_step_due_date: null }, proposals: [] });
    if (method === 'GET' && path === '/api/deals/d1/agent-drafts') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/deals/d1/summary') return jsonResponse(200, { available: false, items: [] });
    if (method === 'GET' && path === '/api/deals/d1/timeline') return jsonResponse(200, { items: [], comments: [] });
    if (method === 'GET' && path === '/api/deals/d1/relation-map') {
      mMapCalls += 1;
      if (mMapCalls === 2) return deferredPostWriteMap.promise;
      return jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '登録済 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: `tok-${mMapCalls}` },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: mapNote, anonymized: false }],
        externalRoles: [],
      });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const mMapWrite = await mount(React.createElement(DealDrawer, { id: 'd1', me: baseMe(), onClose: () => {}, changed: () => {}, say: () => {} }));
  try {
    const tabs = [...mMapWrite.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(30);
    assert.equal(mRolesCalls, 1);
    assert.equal(mMapCalls, 1);
    const editRoleBtn = [...activePanel(mMapWrite.host).querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('登録済 太郎') && b.textContent?.includes('役割')) as HTMLButtonElement;
    await act(async () => { editRoleBtn.click(); });
    await flush(10);
    const noteInput = activePanel(mMapWrite.host).querySelector('input[placeholder="補足メモ"]') as HTMLInputElement;
    assert.ok(noteInput, 'Map role note input must exist');
    await act(async () => { setNativeValue(noteInput, '更新後メモ'); });
    await clickByText(activePanel(mMapWrite.host), '変更を保存');
    await flush(40);
    assert.equal(mRolesCalls, 2, 'Roles post-write GET finished before deferred Map GET without mismatch');
    assert.equal(mMapCalls, 2, 'Map post-write GET still pending, no duplicate GET');
    await act(async () => {
      deferredPostWriteMap.resolve(jsonResponse(200, {
        account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: true,
        contacts: [{ id: 'c1', name: '登録済 太郎', ownerId: 'u1', version: 1, anonymized: false, title: '', department: '', email: '', reportsToContactId: null, reportsToStatus: 'none' }],
        deals: [{ id: 'd1', name: '合成商談', stage: 'discovery' }],
        selectedDeal: { id: 'd1', name: '合成商談', stage: 'discovery', canEditRoles: true, contactRolesToken: 'tok-2' },
        inAccountRoles: [{ id: 'r1', dealId: 'd1', contactId: 'c1', contactName: '登録済 太郎', contactTitle: '', contactDepartment: '', contactEmail: '', role: 'champion', isPrimary: false, note: '更新後メモ', anonymized: false }],
        externalRoles: [],
      }));
    });
    await flush(40);
    assert.equal(mRolesCalls, 2, 'no spurious extra Roles GET after Map write');
    assert.equal(mMapCalls, 2, 'no spurious extra Map GET after Map write');
    assert.match(activePanel(mMapWrite.host).textContent ?? '', /更新後メモ/);
  } finally {
    await mMapWrite.unmount();
  }
});

test('R14-P1-03: AccountDrawer /deals retry detects FLS title omission on /accounts/:id and refreshes RelationMapPanel', async () => {
  let accountGets = 0;
  let dealsGets = 0;
  let mapGets = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/accounts/a1') {
      accountGets += 1;
      return jsonResponse(200, {
        id: 'a1', name: '合成商社', industry: 'IT', website: '', phone: '', address: '', description: '',
        owner_id: 'u1', owner_name: '青木 陽', version: 1, can_edit: false,
        created_at: '2026-01-01', updated_at: '2026-01-01',
        contacts: accountGets === 1
          ? [{ id: 'c1', name: '役職 花子', title: '部長', department: '営業', email: 'h@example.jp', phone: '', mobile: '' }]
          : [{ id: 'c1', name: '役職 花子', department: '営業', email: 'h@example.jp', phone: '', mobile: '' }],
        open_count: 0, open_amount: 0, stalled_count: 0,
      });
    }
    if (method === 'GET' && path === '/api/deals') {
      dealsGets += 1;
      return dealsGets === 1 ? jsonResponse(500, { error: '商談一覧障害' }) : jsonResponse(200, []);
    }
    if (method === 'GET' && path === '/api/custom-fields?objectType=account') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts/a1/hierarchy') {
      return jsonResponse(200, { account: { id: 'a1', name: '合成商社', industry: 'IT', parentAccountId: null }, parent: null, children: [], rollup: { descendantCount: 0, openCount: 0, openAmount: 0, wonCount: 0, wonAmount: 0 } });
    }
    if (method === 'GET' && path.startsWith('/api/attachments?')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts/a1/relation-map') {
      mapGets += 1;
      return mapGets === 1
        ? jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: false,
          contacts: [{ id: 'c1', name: '役職 花子', ownerId: 'u1', version: 1, anonymized: false, title: '部長', department: '営業', email: 'h@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [], selectedDeal: null, inAccountRoles: [], externalRoles: [],
        })
        : jsonResponse(200, {
          account: { id: 'a1', name: '合成商社' }, canReadReportsTo: true, canEditReportsTo: false,
          contacts: [{ id: 'c1', name: '役職 花子', ownerId: 'u1', version: 1, anonymized: false, department: '営業', email: 'h@example.jp', reportsToContactId: null, reportsToStatus: 'none' }],
          deals: [], selectedDeal: null, inAccountRoles: [], externalRoles: [],
        });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${path}` });
  };
  const m = await mount(React.createElement(AccountDrawer, { accountId: 'a1', open: () => {}, onClose: () => {} }));
  try {
    const tabs = [...m.host.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    await act(async () => { tabs[1].click(); });
    await flush(30);
    assert.equal(mapGets, 1);
    assert.match(activePanel(m.host).textContent ?? '', /部長/);
    await act(async () => { tabs[0].click(); });
    await flush(20);
    await clickByText(activePanel(m.host), '再試行');
    await flush(60);
    assert.ok(accountGets >= 2 && mapGets >= 2, `deals retry refreshed /accounts/:id and invalidated Map (account=${accountGets}, map=${mapGets})`);
    await act(async () => { tabs[1].click(); });
    await flush(20);
    assert.equal(activePanel(m.host).textContent?.includes('部長'), false, 'revoked title disappeared from AccountDrawer Map');
  } finally {
    await m.unmount();
  }
});
