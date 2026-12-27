import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let vite: ViteDevServer;
let React: any;
let act: any;
let createRoot: any;
let dom: JSDOM;
let DealTeamPanel: any;
let SharingRulesPanel: any;
let PipelineSettingsPanel: any;
let StandardReportsPanel: any;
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
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'MutationObserver']) {
    try {
      Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true });
    } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  if (w.HTMLCanvasElement) {
    w.HTMLCanvasElement.prototype.getContext = () => ({
      canvas: { width: 400, height: 240 },
      clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {}, closePath() {},
      moveTo() {}, lineTo() {}, arc() {}, rect() {}, fill() {}, stroke() {}, clip() {},
      save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, setTransform() {}, transform() {},
      fillText() {}, strokeText() {}, measureText: (s: string) => ({ width: String(s).length * 7 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      createPattern: () => ({}),
      setLineDash() {}, getLineDash: () => [],
    });
  }
  (w as any).confirm = () => true;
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
  DealTeamPanel = (await vite.ssrLoadModule('/src/ui/DealTeamPanel.tsx')).DealTeamPanel;
  SharingRulesPanel = (await vite.ssrLoadModule('/src/views/SharingRulesPanel.tsx')).SharingRulesPanel;
  PipelineSettingsPanel = (await vite.ssrLoadModule('/src/views/PipelineSettingsPanel.tsx')).PipelineSettingsPanel;
  StandardReportsPanel = (await vite.ssrLoadModule('/src/views/StandardReportsPanel.tsx')).StandardReportsPanel;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

test('DealTeamPanel DOM: manager can add/remove members; read-shared viewer sees list only', async () => {
  const requests: { method: string; path: string; body: any }[] = [];
  let members: any[] = [];
  handler = (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/deals/d1/team') return jsonResponse(200, { items: members });
    if (method === 'GET' && path === '/api/users') {
      return jsonResponse(200, [
        { id: 'u-owner', name: '青木 陽', role: '営業' },
        { id: 'u-bob', name: '早瀬 蓮', role: '営業' },
      ]);
    }
    if (method === 'POST' && path === '/api/deals/d1/team') {
      members = [{ id: 'tm-1', dealId: 'd1', userId: body.userId, userName: '早瀬 蓮', role: body.role, accessLevel: body.accessLevel, createdBy: 'u-mgr', createdAt: '2026-12-28T00:00:00Z' }];
      return jsonResponse(201, members[0]);
    }
    if (method === 'DELETE' && path === '/api/deals/d1/team/u-bob') {
      members = [];
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const mgrMe = { user: { id: 'u-mgr', name: '東 課長', role: '課長' }, team: [{ id: 'u-owner', name: '青木 陽', role: '営業' }], isManager: true, isAdmin: false, stallDays: 14, capabilities: {} };
  const m1 = await mount(DealTeamPanel, { dealId: 'd1', ownerId: 'u-owner', me: mgrMe });
  try {
    assert.ok(m1.container.querySelector('form'), 'manager sees add form');
    await act(async () => {
      setNativeValue(m1.container.querySelector('select[name="userId"]'), 'u-bob');
    });
    await act(async () => {
      m1.container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(35);
    assert.ok(requests.some((r) => r.method === 'POST' && r.path === '/api/deals/d1/team' && r.body?.userId === 'u-bob'));
    assert.match(m1.container.textContent ?? '', /早瀬 蓮/);

    const removeBtn = m1.container.querySelector('button[aria-label="早瀬 蓮を商談チームから外す"]') as HTMLButtonElement;
    assert.ok(removeBtn);
    await act(async () => { removeBtn.click(); });
    await flush(35);
    assert.ok(requests.some((r) => r.method === 'DELETE' && r.path === '/api/deals/d1/team/u-bob'));
  } finally {
    await act(async () => { m1.root.unmount(); });
    m1.container.remove();
  }

  // Read-shared viewer (not owner/manager/admin) sees no form and no remove button.
  members = [{ id: 'tm-2', dealId: 'd1', userId: 'u-viewer', userName: '閲覧 太郎', role: 'viewer', accessLevel: 'read', createdBy: 'u-mgr', createdAt: '2026-12-28T00:00:00Z' }];
  const viewerMe = { user: { id: 'u-viewer', name: '閲覧 太郎', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const m2 = await mount(DealTeamPanel, { dealId: 'd1', ownerId: 'u-owner', me: viewerMe });
  try {
    assert.equal(m2.container.querySelector('form'), null);
    assert.match(m2.container.textContent ?? '', /担当者・上長・管理者のみ可能/);
    assert.equal(m2.container.querySelector('button[aria-label*="外す"]'), null);
  } finally {
    await act(async () => { m2.root.unmount(); });
    m2.container.remove();
  }
});

test('SharingRulesPanel DOM: manager sees scoped options without global; admin sees global option and table controls', async () => {
  let rules: any[] = [];
  const requests: { method: string; path: string; body: any }[] = [];
  let canCreateGlobal = false;
  handler = (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/sharing-rules') return jsonResponse(200, { items: rules });
    if (method === 'GET' && path === '/api/sharing-rules/options') {
      return jsonResponse(200, {
        canCreateGlobal,
        sourceOwners: canCreateGlobal ? [{ id: 'u-a', name: '青木 陽', role: '営業' }, { id: 'u-w', name: '早瀬 蓮', role: '営業' }] : [{ id: 'u-a', name: '青木 陽', role: '営業' }],
        targetUsers: [{ id: 'u-w', name: '早瀬 蓮', role: '営業' }],
        targetRoles: [{ id: 'r-rep', name: '営業' }],
      });
    }
    if (method === 'POST' && path === '/api/sharing-rules') {
      rules = [{ id: 'sr-1', name: body.name, enabled: true, sourceOwnerId: body.sourceOwnerId, sourceOwnerName: '青木 陽', targetUserId: body.targetUserId, targetUserName: '早瀬 蓮', targetRoleId: null, targetRoleName: null, accessLevel: body.accessLevel, createdAt: '', updatedAt: '' }];
      return jsonResponse(201, rules[0]);
    }
    if (method === 'PATCH' && path === '/api/sharing-rules/sr-1') {
      rules = rules.map((r) => (r.id === 'sr-1' ? { ...r, ...body } : r));
      return jsonResponse(200, rules[0]);
    }
    if (method === 'DELETE' && path === '/api/sharing-rules/sr-1') {
      rules = [];
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  // Manager: no global option.
  const mgr = await mount(SharingRulesPanel, { say: () => {} });
  try {
    assert.equal(mgr.container.textContent?.includes('全社（全担当者）'), false);
    assert.match(mgr.container.textContent ?? '', /上長メモは共有されません/);
    await act(async () => {
      setNativeValue(mgr.container.querySelector('input[name="name"]'), 'チーム共有A');
      setNativeValue(mgr.container.querySelector('select[name="targetUserId"]'), 'u-w');
    });
    await act(async () => {
      mgr.container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(35);
    assert.ok(requests.some((r) => r.method === 'POST' && r.path === '/api/sharing-rules' && r.body?.sourceOwnerId === 'u-a'));
    assert.ok(mgr.container.querySelector('table caption'));
    const toggleBtn = mgr.container.querySelector('button[aria-label="共有ルール「チーム共有A」を停止"]') as HTMLButtonElement;
    assert.ok(toggleBtn);
    await act(async () => { toggleBtn.click(); });
    await flush(35);
    assert.ok(requests.some((r) => r.method === 'PATCH' && r.path === '/api/sharing-rules/sr-1' && r.body?.enabled === false));
    const delBtn = mgr.container.querySelector('button[aria-label="共有ルール「チーム共有A」を削除"]') as HTMLButtonElement;
    assert.ok(delBtn);
    await act(async () => { delBtn.click(); });
    await flush(35);
    assert.ok(requests.some((r) => r.method === 'DELETE' && r.path === '/api/sharing-rules/sr-1'));
  } finally {
    await act(async () => { mgr.root.unmount(); });
    mgr.container.remove();
  }

  // Admin: global option present.
  canCreateGlobal = true;
  const adm = await mount(SharingRulesPanel, { say: () => {} });
  try {
    assert.ok(adm.container.querySelector('select[name="sourceOwnerId"] option[value=""]'));
  } finally {
    await act(async () => { adm.root.unmount(); });
    adm.container.remove();
  }
});

test('PipelineSettingsPanel DOM: edits stages and surfaces 409 STAGE_IN_USE error clearly', async () => {
  const pipe = {
    id: 'p-1',
    name: '標準パイプライン',
    isDefault: true,
    createdAt: '',
    updatedAt: '',
    stages: [
      { key: 'contact', label: '初回接触', category: 'open', probability: 10, stallDays: 14, sort: 0, exitCriteria: {} },
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, stallDays: 14, sort: 1, exitCriteria: {} },
      { key: 'won', label: '受注', category: 'won', probability: 100, stallDays: 14, sort: 4, exitCriteria: {} },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, stallDays: 14, sort: 5, exitCriteria: {} },
    ],
  };
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: [pipe] });
    if (method === 'PATCH' && path === '/api/pipelines/p-1') {
      return jsonResponse(409, { error: '進行中または既存の商談が使用しているステージは除外できません: contact（2件）', code: 'STAGE_IN_USE' });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(PipelineSettingsPanel, { changed: () => {}, say: () => {} });
  try {
    assert.match(container.textContent ?? '', /名称・順序・移行条件/);
    const editBtn = container.querySelector('button[aria-label="パイプライン「標準パイプライン」を編集"]') as HTMLButtonElement;
    assert.ok(editBtn);
    await act(async () => { editBtn.click(); });
    await flush(20);
    // Disable contact and submit -> displays 409 STAGE_IN_USE alert.
    const contactToggle = container.querySelector('input[aria-label="contactを有効にする"]') as HTMLInputElement;
    await act(async () => { contactToggle.click(); });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(35);
    const alert = container.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.match(alert.textContent ?? '', /使用しているステージは除外できません/);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('StandardReportsPanel DOM: runs account/product presets, hides team scope from reps, and omits scheduleCron UI', async () => {
  const queries: any[] = [];
  handler = (method, path, body) => {
    if (method === 'POST' && path === '/api/reports/semantic/query') {
      queries.push(body);
      if (body.cube === 'quote_lines') {
        return jsonResponse(200, {
          cube: 'quote_lines',
          dimensions: body.query.dimensions,
          measures: body.query.measures,
          data: [{ 'quote_lines.product_name': '製品アルファ', 'quote_lines.sum_quantity': 5, 'quote_lines.sum_net_amount': 500000 }],
        });
      }
      return jsonResponse(200, {
        cube: 'deals',
        dimensions: body.query.dimensions,
        measures: body.query.measures,
        data: [{ 'deals.account_name': 'サンプル商事', 'deals.count': 3, 'deals.sum_amount': 3000000 }],
      });
    }
    if (method === 'GET' && path === '/api/reports/custom') return jsonResponse(200, { items: [] });
    return jsonResponse(404, { error: 'not found' });
  };

  const repMe = { user: { id: 'u-rep', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const m1 = await mount(StandardReportsPanel, { me: repMe, rev: 0, say: () => {} });
  try {
    // Initial preset (deals by account) ran and rendered semantic table.
    assert.ok(queries.some((q) => q.cube === 'deals' && q.query.dimensions.includes('deals.account_name')));
    assert.match(m1.container.textContent ?? '', /サンプル商事/);
    assert.ok(m1.container.querySelector('table caption'));
    // Rep cannot pick team scope.
    assert.equal(m1.container.querySelector('select[name="scope"] option[value="team"]'), null);
    // Opus P2-4: no scheduleCron / scheduled delivery UI anywhere.
    assert.equal(/scheduleCron|定期配信|cron/i.test(m1.container.textContent ?? ''), false);

    // Click product preset.
    const prodBtn = buttonByText(m1.container, '製品別見積集計');
    assert.ok(prodBtn);
    await act(async () => { prodBtn.click(); });
    await flush(35);
    assert.ok(queries.some((q) => q.cube === 'quote_lines' && q.query.dimensions.includes('quote_lines.product_name')));
    assert.match(m1.container.textContent ?? '', /製品アルファ/);
  } finally {
    await act(async () => { m1.root.unmount(); });
    m1.container.remove();
  }

  // Manager sees team scope option.
  const mgrMe = { ...repMe, isManager: true };
  const m2 = await mount(StandardReportsPanel, { me: mgrMe, rev: 0, say: () => {} });
  try {
    assert.ok(m2.container.querySelector('select[name="scope"] option[value="team"]'));
  } finally {
    await act(async () => { m2.root.unmount(); });
    m2.container.remove();
  }
});

test('StandardReportsPanel DOM: drops stale out-of-order responses, reruns active saved report, and shows truncation warning', async () => {
  let resolveSlow!: (v: any) => void;
  const slowPromise = new Promise<any>((r) => { resolveSlow = r; });
  let savedRunCount = 0;
  let presetQueryCount = 0;
  const savedReport = {
    id: 'rep-saved-1',
    ownerId: 'u-rep',
    scope: 'personal',
    name: '保存済み活動レポート',
    cubeName: 'activities',
    query: { measures: ['activities.count'], dimensions: ['activities.kind'], filters: [], limit: 2 },
    chartType: 'bar',
  };
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/reports/custom') return jsonResponse(200, { items: [savedReport] });
    if (method === 'POST' && path === '/api/reports/semantic/query') {
      presetQueryCount += 1;
      if (body.cube === 'deals' && body.query.dimensions.includes('deals.account_industry')) {
        return slowPromise;
      }
      if (body.cube === 'quote_lines') {
        return jsonResponse(200, {
          cube: 'quote_lines',
          dimensions: ['quote_lines.product_name'],
          measures: ['quote_lines.sum_quantity', 'quote_lines.sum_net_amount'],
          data: [{ 'quote_lines.product_name': '最新製品結果', 'quote_lines.sum_quantity': 2, 'quote_lines.sum_net_amount': 20000 }],
        });
      }
      return jsonResponse(200, {
        cube: 'deals',
        dimensions: body.query.dimensions,
        measures: body.query.measures,
        data: [],
      });
    }
    if (method === 'POST' && path === '/api/reports/custom/rep-saved-1/run') {
      savedRunCount += 1;
      return jsonResponse(200, {
        cube: 'activities',
        dimensions: ['activities.kind'],
        measures: ['activities.count'],
        data: [
          { 'activities.kind': 'call', 'activities.count': 4 },
          { 'activities.kind': 'meeting', 'activities.count': 2 },
        ],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const repMe = { user: { id: 'u-rep', name: '青木 陽', role: '営業' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const { root, container } = await mount(StandardReportsPanel, { me: repMe, rev: 0, say: () => {} });
  try {
    // Trigger slow request (industry), then fast request (product). Resolve slow AFTER fast -> fast result must stay.
    await act(async () => { buttonByText(container, '業種別パイプライン')!.click(); });
    await act(async () => { buttonByText(container, '製品別見積集計')!.click(); });
    await flush(30);
    assert.match(container.textContent ?? '', /最新製品結果/);
    await act(async () => {
      resolveSlow(jsonResponse(200, {
        cube: 'deals',
        dimensions: ['deals.account_industry'],
        measures: ['deals.count', 'deals.sum_amount'],
        data: [{ 'deals.account_industry': '古い業種結果', 'deals.count': 99, 'deals.sum_amount': 999 }],
      }));
    });
    await flush(30);
    assert.match(container.textContent ?? '', /最新製品結果/);
    assert.equal(container.textContent?.includes('古い業種結果'), false);

    // Run saved report with limit=2 returning 2 rows -> truncation warning appears; clicking 再実行 reruns saved report.
    const runSavedBtn = container.querySelector('button[aria-label="保存済みレポート「保存済み活動レポート」を実行"]') as HTMLButtonElement;
    assert.ok(runSavedBtn);
    await act(async () => { runSavedBtn.click(); });
    await flush(30);
    assert.equal(savedRunCount, 1);
    assert.match(container.textContent ?? '', /表示上限（2グループ）に達しました/);
    const presetBeforeRerun = presetQueryCount;
    const rerunBtn = buttonByText(container, '再実行')!;
    await act(async () => { rerunBtn.click(); });
    await flush(30);
    assert.equal(savedRunCount, 2);
    assert.equal(presetQueryCount, presetBeforeRerun);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('PipelineSettingsPanel DOM: rejects zero open stages and syncs isDefault when changed from list while editing', async () => {
  let pipes = [
    {
      id: 'p-1', name: '第一パイプ', isDefault: true, createdAt: '', updatedAt: '',
      stages: [
        { key: 'contact', label: '初回接触', category: 'open', probability: 10, stallDays: 14, sort: 0, exitCriteria: {} },
        { key: 'won', label: '受注', category: 'won', probability: 100, stallDays: 14, sort: 4, exitCriteria: {} },
        { key: 'lost', label: '失注', category: 'lost', probability: 0, stallDays: 14, sort: 5, exitCriteria: {} },
      ],
    },
    {
      id: 'p-2', name: '第二パイプ', isDefault: false, createdAt: '', updatedAt: '',
      stages: [
        { key: 'contact', label: '接触', category: 'open', probability: 10, stallDays: 14, sort: 0, exitCriteria: {} },
        { key: 'won', label: '受注', category: 'won', probability: 100, stallDays: 14, sort: 4, exitCriteria: {} },
        { key: 'lost', label: '失注', category: 'lost', probability: 0, stallDays: 14, sort: 5, exitCriteria: {} },
      ],
    },
  ];
  const patches: any[] = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/pipelines') return jsonResponse(200, { items: pipes });
    if (method === 'PATCH' && path === '/api/pipelines/p-2') {
      patches.push({ path, body });
      pipes = pipes.map((p) => ({ ...p, isDefault: p.id === 'p-2' }));
      return jsonResponse(200, pipes[1]);
    }
    if (method === 'PATCH' && path === '/api/pipelines/p-1') {
      patches.push({ path, body });
      return jsonResponse(200, pipes[0]);
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(PipelineSettingsPanel, { changed: () => {}, say: () => {} });
  try {
    // Open edit on p-1 (currently default=true).
    await act(async () => { (container.querySelector('button[aria-label="パイプライン「第一パイプ」を編集"]') as HTMLButtonElement).click(); });
    await flush(20);
    // Change default to p-2 from list while editing p-1 -> p-1 edit form's isDefault must sync to false!
    await act(async () => { (container.querySelector('button[aria-label="パイプライン「第二パイプ」を既定に設定"]') as HTMLButtonElement).click(); });
    await flush(30);
    const saveBtn = buttonByText(container, '変更を保存')!;
    await act(async () => { saveBtn.form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await flush(30);
    const p1Save = patches.find((p) => p.path === '/api/pipelines/p-1');
    assert.ok(p1Save);
    assert.equal(p1Save.body.isDefault, false, 'editing p-1 must not revert default back from p-2');

    // Disable the only open stage (contact) -> shows validation alert and does not submit PATCH.
    const patchCountBefore = patches.length;
    await act(async () => { (container.querySelector('button[aria-label="パイプライン「第一パイプ」を編集"]') as HTMLButtonElement).click(); });
    await flush(20);
    await act(async () => { (container.querySelector('input[aria-label="contactを有効にする"]') as HTMLInputElement).click(); });
    await act(async () => { container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await flush(20);
    assert.equal(patches.length, patchCountBefore);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /進行中（open）カテゴリ/);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
