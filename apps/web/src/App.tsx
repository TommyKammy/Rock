import { Building2, Contact as ContactIcon, LineChart, ListTodo, type LucideIcon, Mountain, Plus, Receipt, SquareKanban, Table2, Target, TrendingUp } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type Me, type Person, api, currentUser, switchUser, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Avatar, Button, cardClass, selectClass } from '@/ui/kit';
import { Accounts } from '@/views/Accounts';
import { Board } from '@/views/Board';
import { DealDrawer } from '@/views/DealDrawer';
import { DealsTable } from '@/views/DealsTable';
import { Contacts } from '@/views/Contacts';
import { Forecast } from '@/views/Forecast';
import { Leads } from '@/views/Leads';
import { Quotes } from '@/views/Quotes';
import { Tasks } from '@/views/Tasks';
import { NewDeal } from '@/views/NewDeal';
import { Overview } from '@/views/Overview';

const PAGES = {
  overview: { label: '案件の状況', icon: TrendingUp, note: '止まっている商談と、この1週間の動き' },
  board: { label: 'ボード', icon: SquareKanban, note: 'カードを動かすとステージが変わります' },
  deals: { label: '商談一覧', icon: Table2, note: '直近90日に終えた商談を含みます' },
  accounts: { label: '取引先', icon: Building2, note: '取引先は全員に見え、金額は自分に見える商談だけの合計です' },
  contacts: { label: '担当者', icon: ContactIcon, note: '取引先の担当者。自分と部下の範囲だけが見えます' },
  leads: { label: 'リード', icon: Target, note: '見込み客を評価し、取引先・担当者・商談へ変換します' },
  tasks: { label: 'タスク', icon: ListTodo, note: '自分とチームのToDo・電話・打合せ・メール。完了すると商談の経緯に残ります' },
  quotes: { label: '見積', icon: Receipt, note: '明細から見積を作成。値引きが基準を超えると上長の承認が必要です' },
  forecast: { label: '予測', icon: LineChart, note: '確率で加重した見込みと、過去の予測スナップショット' },
} satisfies Record<string, { label: string; icon: LucideIcon; note: string }>;
export type PageId = keyof typeof PAGES;
export type ViewProps = { me: Me; owner: string; setOwner: (id: string) => void; open: (id: string) => void; go: (p: PageId) => void; rev: number; changed: () => void; say: (m: string, bad?: boolean) => void };

export function App() {
  const [user, setUser] = useState(currentUser());
  const pick = (id: string | null) => { switchUser(id); setUser(id); };
  return user ? <Shell key={user} pick={pick} /> : <PickUser pick={pick} />;
}

const Brand = () => <span className="flex size-8 shrink-0 items-center justify-center rounded-fu-sm text-fu-accent-ink shadow-fu-button [background:var(--fu-accent-grad)]"><Mountain /></span>;

function PickUser({ pick }: { pick: (id: string) => void }) {
  const { data, error } = useData<Person[]>('/users');
  return (
    <main className="mx-auto flex min-h-dvh w-[min(480px,calc(100vw-32px))] flex-col justify-center py-10">
      <Brand />
      <h1 className="mt-4 text-xl font-medium tracking-[-0.02em]">誰として使いますか</h1>
      <p className="mt-1 mb-5 text-[13px] text-fu-muted">お試し用の切り替えです。本物のログインではありません。</p>
      {error && <p role="alert" className="mb-3 text-sm text-fu-negative-text">{error}</p>}
      <ul className={cn(cardClass, 'overflow-hidden')}>
        {data?.map((u) => (
          <li key={u.id} className="border-b border-fu-line last:border-0">
            <button type="button" onClick={() => pick(u.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-fu-sunken focus-visible:-outline-offset-2"><Avatar id={u.id} name={u.name} size={32} /><span className="flex-1 text-sm font-medium">{u.name}</span><span className="text-xs text-fu-muted">{u.role}</span></button>
          </li>
        ))}
      </ul>
    </main>
  );
}

const fromHash = (): PageId | null => { const p = location.hash.slice(2); return p in PAGES ? (p as PageId) : null; };

function Shell({ pick }: { pick: (id: string | null) => void }) {
  const [me, setMe] = useState<Me>(); const [failed, setFailed] = useState('');
  const [page, setPage] = useState<PageId | null>(fromHash());
  const [deal, setDeal] = useState<string | null>(null); const [creating, setCreating] = useState(false);
  const [owner, setOwner] = useState(''); const [rev, setRev] = useState(0);
  const [toast, setToast] = useState<{ m: string; bad?: boolean; n: number } | null>(null);
  const say = useCallback((m: string, bad?: boolean) => setToast((t) => ({ m, bad, n: (t?.n ?? 0) + 1 })), []);
  const changed = useCallback(() => setRev((x) => x + 1), []);
  useEffect(() => { api<Me>('GET', '/me').then(setMe, (e) => { if (e.status === 401) pick(null); else setFailed(e.message); }); }, []);
  useEffect(() => { const f = () => { setPage(fromHash()); window.scrollTo(0, 0); }; addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  const toastBox = useRef<HTMLDivElement>(null);
  useEffect(() => { const b = toastBox.current; if (!b) return; if (b.matches(':popover-open')) b.hidePopover(); if (toast) b.showPopover(); }, [toast]); // re-shown each time, so it sits above an open dialog
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), toast.bad ? 8000 : 3500); return () => clearTimeout(t); }, [toast]);
  if (!me) return <p role="status" className="p-6 text-sm text-fu-muted">{failed || '読み込んでいます…'}</p>;

  const at: PageId = page ?? (me.isManager ? 'overview' : 'board');
  const go = (p: PageId) => { location.hash = `/${p}`; };
  const view: ViewProps = { me, owner, setOwner, open: setDeal, go, rev, changed, say };
  const View = { overview: Overview, board: Board, deals: DealsTable, accounts: Accounts, contacts: Contacts, leads: Leads, tasks: Tasks, quotes: Quotes, forecast: Forecast }[at];
  return (
    <div className="min-h-dvh lg:pl-60">
      <aside className="flex flex-wrap items-center gap-3 border-b border-fu-line bg-fu-surface p-3 lg:fixed lg:inset-y-0 lg:left-0 lg:w-60 lg:flex-col lg:items-stretch lg:gap-5 lg:border-r lg:border-b-0">
        <div className="flex items-center gap-2.5 lg:px-1 lg:pt-1"><Brand /><div><p className="text-[15px] leading-5 font-medium tracking-[-0.02em]">Rock</p><p className="text-xs leading-4 text-fu-muted">お試し版・合成データ</p></div></div>
        <nav aria-label="メイン" className="order-last flex basis-full gap-1 overflow-x-auto lg:order-none lg:flex-1 lg:basis-auto lg:flex-col lg:gap-0.5">
          {(Object.keys(PAGES) as PageId[]).map((p) => {
            const Icon = PAGES[p].icon; const on = p === at;
            return (
              <a key={p} href={`#/${p}`} aria-current={on ? 'page' : undefined}
                className={cn('flex h-9 shrink-0 items-center gap-2.5 rounded-fu-md border px-2.5 text-[13px] font-medium whitespace-nowrap focus-visible:-outline-offset-2', on ? 'border-fu-line-strong bg-fu-selected text-fu-ink' : 'border-transparent text-fu-muted hover:bg-fu-hover hover:text-fu-ink')}>
                <Icon />{PAGES[p].label}</a>
            );
          })}
        </nav>
        <div className="ml-auto flex min-w-0 items-center gap-2.5 lg:ml-0 lg:border-t lg:border-fu-line lg:pt-3">
          <Avatar id={me.user.id} name={me.user.name} size={32} />
          <div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium">{me.user.name}</p><p className="truncate text-xs text-fu-muted">{me.user.role}</p></div>
          <Button size="sm" onClick={() => pick(null)}>切り替え</Button>
        </div>
      </aside>
      <main className="p-4 lg:p-6">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div><h1 className="text-xl leading-7 font-medium tracking-[-0.02em]">{PAGES[at].label}</h1><p className="text-[13px] text-fu-muted">{PAGES[at].note}</p></div>
          <div className="flex flex-wrap items-center gap-2">
            {me.isManager && (at === 'board' || at === 'deals') && (
              <select aria-label="担当者で絞り込む" value={owner} onChange={(e) => setOwner(e.target.value)} className={selectClass}>
                <option value="">担当者：全員</option>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            )}
            <Button variant="primary" onClick={() => setCreating(true)}><Plus />商談を追加</Button>
          </div>
        </header>
        <View {...view} />
      </main>
      {creating && <NewDeal me={me} say={say} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); changed(); setDeal(id); }} />}
      {deal && <DealDrawer key={deal} id={deal} me={me} changed={changed} say={say} onClose={() => setDeal(null)} />}
      <div ref={toastBox} popover="manual" role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-auto bottom-5 mx-auto my-0 w-fit bg-transparent p-2">
        {toast && <p key={toast.n} className={cn('rounded-fu-md border px-4 py-2.5 text-sm font-medium shadow-fu-overlay', toast.bad ? 'border-fu-negative/20 bg-fu-negative-soft text-fu-negative-text' : 'border-fu-line bg-fu-surface text-fu-ink')}>{toast.m}</p>}
      </div>
    </div>
  );
}
