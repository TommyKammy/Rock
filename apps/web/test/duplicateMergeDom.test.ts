import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import react from '@vitejs/plugin-react';
import { JSDOM } from 'jsdom';
import { createServer, type ViteDevServer } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VISIBILITY_NOTE = '統合元の商談関係者の役割・メモと添付ファイルは、統合先の担当者を閲覧できる利用者にも見えるようになる場合があります。役割・メモの閲覧には、その商談の閲覧権限も必要です。';
const baseMessage = (label: string) => `${label}を統合します。最初に選んだレコードを残し、残りはアーカイブします。関連する商談・担当者・タスク等のリンクも付け替えます。よろしいですか？`;

const GROUPS = {
  account: { entity: 'account', match: 'name', key: '青葉商事', records: [{ id: 'a-1', name: '青葉商事' }, { id: 'a-2', name: '青葉商事（重複）' }] },
  contact: { entity: 'contact', match: 'email', key: 'sato@example.com', records: [{ id: 'c-1', name: '佐藤 一' }, { id: 'c-2', name: '佐藤 一（重複）' }] },
  lead: { entity: 'lead', match: 'email', key: 'ito@example.com', records: [{ id: 'l-1', company_name: '若葉工業', contact_name: '伊藤 花' }, { id: 'l-2', company_name: '若葉工業', contact_name: '伊藤 花（重複）' }] },
} as const;
type Entity = keyof typeof GROUPS;

let vite: ViteDevServer;
let React: any;
let act: any;
let createRoot: any;
let dom: JSDOM;
let Settings: any;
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

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/' });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
    try {
      Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true });
    } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const url = new URL(String(input), 'http://127.0.0.1:8790');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    return handler(String(init.method ?? 'GET').toUpperCase(), url.pathname + url.search, body);
  };
  React = await import('react');
  act = React.act;
  createRoot = (await import('react-dom/client')).createRoot;
  vite = await createServer({
    configFile: false,
    root: ROOT,
    plugins: [react()],
    resolve: { alias: { '@': resolve(ROOT, 'src') } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  });
  Settings = (await vite.ssrLoadModule('/src/views/Settings.tsx')).Settings;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

/** 設定画面の「重複候補の統合」で2件を選び、統合ボタンを押す。確認文と送信内容を返す。 */
async function mergeFromSettings(entity: Entity, answer: boolean) {
  const confirms: string[] = [];
  const merges: any[] = [];
  const messages: string[] = [];
  let changedCount = 0;
  (dom.window as any).confirm = (message: string) => { confirms.push(message); return answer; };
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/duplicates') return jsonResponse(200, { groups: [GROUPS[entity]] });
    if (method === 'POST' && path === '/api/duplicates/merge') { merges.push(body); return jsonResponse(200, { ok: true }); }
    return jsonResponse(404, { error: 'not found' });
  };
  dom.window.sessionStorage.setItem('rock-settings-category', 'duplicates');
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const me = { user: { id: 'u-mgr', name: '東 課長', role: '課長' }, team: [], isManager: true, isAdmin: false, stallDays: 14, capabilities: {} };
  try {
    await act(async () => {
      root.render(React.createElement(Settings, { me, rev: 0, changed: () => { changedCount += 1; }, say: (m: string) => { messages.push(m); } }));
    });
    await flush(35);
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
    assert.equal(boxes.length, 2, '重複候補が2件表示される');
    for (const box of boxes) await act(async () => { box.click(); });
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('選択した2件を統合')) as HTMLButtonElement | undefined;
    assert.ok(button, '統合ボタンが表示される');
    await act(async () => { button.click(); });
    await flush(35);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
  return { confirms, merges, messages, changedCount };
}

test('担当者の統合では、見える範囲が広がる場合があることを確認文で説明する', async () => {
  const { confirms } = await mergeFromSettings('contact', false);
  assert.equal(confirms.length, 1);
  assert.ok(confirms[0]!.includes(VISIBILITY_NOTE), confirms[0]);
  assert.equal(confirms[0]!.replace(`\n\n${VISIBILITY_NOTE}\n\n`, ''), baseMessage('担当者'), '既存の説明は残す');
});

test('取引先・リードの統合の確認文は変わらない', async () => {
  assert.deepEqual((await mergeFromSettings('account', false)).confirms, [baseMessage('取引先')]);
  assert.deepEqual((await mergeFromSettings('lead', false)).confirms, [baseMessage('リード')]);
});

test('確認でキャンセルすると統合を送信しない', async () => {
  for (const entity of ['account', 'contact', 'lead'] as const) {
    const { confirms, merges, messages, changedCount } = await mergeFromSettings(entity, false);
    assert.equal(confirms.length, 1, entity);
    assert.deepEqual(merges, [], entity);
    assert.deepEqual(messages, [], entity);
    assert.equal(changedCount, 0, entity);
  }
});

test('確認で承諾すると、最初に選んだレコードを統合先として1回だけ送信する', async () => {
  for (const [entity, label] of [['account', '取引先'], ['contact', '担当者'], ['lead', 'リード']] as const) {
    const { merges, messages, changedCount } = await mergeFromSettings(entity, true);
    const [primary, duplicate] = GROUPS[entity].records;
    assert.deepEqual(merges, [{ entity, primaryId: primary.id, duplicateIds: [duplicate.id] }], entity);
    assert.deepEqual(messages, [`${label}を統合しました。`], entity);
    assert.equal(changedCount, 1, entity);
  }
});
