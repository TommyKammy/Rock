import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flexRender } from '@tanstack/react-table';
import { type LegacyColumnDef, getCoreRowModel, useLegacyTable } from '@tanstack/react-table/legacy';
import { QueryBuilder, type Field, type RuleGroupType } from 'react-querybuilder';
import type { ViewProps } from '@/App';
import { api, type Deal } from '@/lib/api';
import { useAgentDraftCounts } from '@/lib/useAgentDraftCounts';
import { ago, day, money, stageLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, SearchBox, Segments, Stale, cardClass, inputClass, selectClass, table } from '@/ui/kit';
import { OwnerLink } from '@/ui/OwnerLink';
import { OwnerDrawer } from '@/ui/OwnerDrawer';

type SavedView = {
  id: string; objectType: string; ownerId: string; ownerName: string; name: string;
  scope: 'personal' | 'team'; filter: RuleGroupType; sort: { field: string; dir: 'asc' | 'desc' }; columns: string[];
};
type QueryPage = { items: Deal[]; total: number; page: number; pageSize: number; hasMore: boolean };
type CustomDef = { id: string; key: string; label: string; type: string; active: boolean; options: string[] };

const TABS: [string, string][] = [['open', '進行中'], ['stalled', '停滞'], ['overdue', '予定日超過'], ['won', '受注'], ['lost', '失注'], ['all', 'すべて']];
const SORTS: [string, 'asc' | 'desc', string][] = [
  ['close_date', 'asc', '完了予定が近い順'],
  ['amount', 'desc', '金額が大きい順'],
  ['quiet_days', 'desc', '長く止まっている順'],
  ['touched_at', 'desc', '更新が新しい順'],
  ['name', 'asc', '商談名順'],
];
const EMPTY_FILTER: RuleGroupType = { combinator: 'and', rules: [] };
const BASE_OPERATORS = [
  { name: '=', label: '=' },
  { name: '!=', label: '≠' },
  { name: 'contains', label: '含む' },
  { name: '>=', label: '以上' },
  { name: '<=', label: '以下' },
  { name: 'null', label: '空' },
  { name: 'notNull', label: '入力あり' },
];
const BASE_FIELDS: Field[] = [
  { name: 'name', label: '商談名', operators: BASE_OPERATORS },
  { name: 'stage', label: 'ステージ', valueEditorType: 'select', values: [
    { name: 'contact', label: '初回接触' }, { name: 'discovery', label: 'ヒアリング' },
    { name: 'proposal', label: '提案' }, { name: 'negotiation', label: '交渉' },
    { name: 'won', label: '受注' }, { name: 'lost', label: '失注' },
  ], operators: [{ name: '=', label: '=' }, { name: '!=', label: '≠' }] },
  { name: 'amount', label: '金額', inputType: 'number', operators: BASE_OPERATORS.filter((o) => o.name !== 'contains') },
  { name: 'close_date', label: '完了予定日', inputType: 'date', operators: BASE_OPERATORS.filter((o) => o.name !== 'contains') },
  { name: 'next_step', label: '次の一手', operators: BASE_OPERATORS },
  { name: 'quiet_days', label: '接点なし日数', inputType: 'number', operators: BASE_OPERATORS.filter((o) => o.name !== 'contains') },
];

export function DealsTable({ owner, open, rev, me }: ViewProps) {
  const agentDraftCounts = useAgentDraftCounts(rev);
  const [tab, setTab] = useState('open');
  const [text, setText] = useState('');
  const [sortIdx, setSortIdx] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 25;
  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState<RuleGroupType>(EMPTY_FILTER);
  const [appliedFilter, setAppliedFilter] = useState<RuleGroupType>(EMPTY_FILTER);
  const [views, setViews] = useState<SavedView[]>([]);
  const [selectedViewId, setSelectedViewId] = useState('');
  const [newViewName, setNewViewName] = useState('');
  const [newViewScope, setNewViewScope] = useState<'personal' | 'team'>('personal');
  const [customFields, setCustomFields] = useState<CustomDef[]>([]);
  const [result, setResult] = useState<QueryPage | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [bulkStage, setBulkStage] = useState('');
  const [bulkCloseDate, setBulkCloseDate] = useState('');
  const [bulkNextStep, setBulkNextStep] = useState('');
  const [bulkLostReason, setBulkLostReason] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [ownerDetail, setOwnerDetail] = useState<{ id: string; name: string } | null>(null);
  const [ownerDeals, setOwnerDeals] = useState<Deal[]>([]);
  const loadSeqRef = useRef(0);

  const canCreateTeamView = Boolean(me?.isManager || me?.isAdmin);
  const currentSort = SORTS[sortIdx];

  const loadViews = useCallback(async () => {
    try {
      const r = await api<{ items: SavedView[] }>('GET', '/views?objectType=deal');
      setViews(r.items);
    } catch { /* ignore background error */ }
  }, []);

  const loadCustomFields = useCallback(async () => {
    try {
      const r = await api<CustomDef[]>('GET', '/custom-fields?objectType=deal');
      setCustomFields(Array.isArray(r) ? r.filter((f) => f.active) : []);
    } catch { /* optional */ }
  }, []);

  const loadPage = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const res = await api<QueryPage>('POST', '/views/query', {
        objectType: 'deal',
        page,
        pageSize,
        search: text.trim() || undefined,
        ownerId: owner || undefined,
        statusTab: tab,
        filter: appliedFilter.rules.length ? appliedFilter : undefined,
        sort: { field: currentSort[0], dir: currentSort[1] },
      });
      if (seq !== loadSeqRef.current) return;
      setResult(res);
      setError('');
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError((e as Error).message);
    }
  }, [page, pageSize, text, owner, tab, appliedFilter, currentSort]);

  useEffect(() => { void loadViews(); void loadCustomFields(); }, [loadViews, loadCustomFields]);
  useEffect(() => { void loadPage(); }, [loadPage, rev]);
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadPage();
    }, 15_000);
    const onVis = () => {
      if (document.visibilityState === 'visible') void loadPage();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [loadPage]);
  useEffect(() => { setSelectedIds({}); }, [page, text, owner, tab, appliedFilter, sortIdx]);
  useEffect(() => { setPage(1); }, [owner]);
  useEffect(() => {
    if (!ownerDetail) return;
    let alive = true;
    api<Deal[]>('GET', '/deals').then((ds) => { if (alive) setOwnerDeals(ds); }, () => { if (alive) setOwnerDeals([]); });
    return () => { alive = false; };
  }, [ownerDetail, rev]);

  const filterFields = useMemo<Field[]>(() => {
    const custom: Field[] = customFields.map((cf) => ({
      name: `custom.${cf.key}`,
      label: `カスタム: ${cf.label}`,
      ...(cf.type === 'number' || cf.type === 'integer' ? { inputType: 'number' } : cf.type === 'date' ? { inputType: 'date' } : cf.type === 'select' ? { valueEditorType: 'select', values: cf.options.map((o) => ({ name: o, label: o })) } : {}),
      operators: cf.type === 'number' || cf.type === 'integer' || cf.type === 'date' ? BASE_OPERATORS.filter((o) => o.name !== 'contains') : BASE_OPERATORS,
    }));
    return [...BASE_FIELDS, ...custom];
  }, [customFields]);

  const rows = result?.items ?? [];
  const chosenIds = rows.filter((r) => selectedIds[r.id]).map((r) => r.id);
  const allVisibleSelected = rows.length > 0 && chosenIds.length === rows.length;

  const toggleRow = useCallback((id: string) => {
    setSelectedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);
  const toggleAll = useCallback((checked: boolean) => {
    if (!checked) { setSelectedIds({}); return; }
    const next: Record<string, boolean> = {};
    for (const r of rows) next[r.id] = true;
    setSelectedIds(next);
  }, [rows]);

  const openOwner = useCallback((id: string, name: string) => setOwnerDetail({ id, name }), []);
  const closeOwner = () => {
    const id = ownerDetail?.id; setOwnerDetail(null);
    if (id) setTimeout(() => { document.querySelector<HTMLButtonElement>('[data-owner-link="' + id + '"]')?.focus(); }, 0);
  };

  const columns = useMemo<LegacyColumnDef<Deal>[]>(() => [
    {
      id: 'select',
      header: () => <input type="checkbox" aria-label="すべて選択" checked={allVisibleSelected} onChange={(e) => toggleAll(e.target.checked)} />,
      cell: ({ row }) => <input type="checkbox" aria-label={`${row.original.name}を選択`} checked={Boolean(selectedIds[row.original.id])} onClick={(e) => e.stopPropagation()} onChange={() => toggleRow(row.original.id)} />,
    },
    {
      accessorKey: 'name',
      header: '商談',
      cell: ({ row }) => {
        const d = row.original;
        const draftCount = agentDraftCounts[d.id] ?? 0;
        return (
          <div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" className="text-left font-medium underline-offset-4 hover:underline" onClick={(e) => { e.stopPropagation(); open(d.id); }}>{d.name}</button>
              {draftCount > 0 && <Badge tone="blue">AI下書き {draftCount}件</Badge>}
            </div>
            <p className="mt-0.5 text-xs text-fu-muted">{d.account_name}</p>
          </div>
        );
      },
    },
    {
      accessorKey: 'owner_name',
      header: '担当者',
      cell: ({ row }) => <OwnerLink ownerId={row.original.owner_id} ownerName={row.original.owner_name} onOpen={openOwner} />,
    },
    {
      accessorKey: 'stage',
      header: 'ステージ',
      cell: ({ row }) => <Badge tone={row.original.stage === 'won' ? 'green' : row.original.stage === 'lost' ? 'plain' : 'blue'}>{stageLabel(row.original.stage)}</Badge>,
    },
    {
      accessorKey: 'amount',
      header: '金額',
      cell: ({ row }) => <span className="font-medium whitespace-nowrap tabular-nums">{money(row.original.amount)}</span>,
    },
    {
      accessorKey: 'close_date',
      header: '完了予定',
      cell: ({ row }) => <span className={cn('whitespace-nowrap tabular-nums', row.original.is_overdue && 'font-medium text-fu-warning-text')}>{day(row.original.close_date)}{row.original.is_overdue && '（超過）'}</span>,
    },
    {
      accessorKey: 'touched_at',
      header: '最後の更新',
      cell: ({ row }) => row.original.is_stalled ? <Badge tone="red">{row.original.quiet_days}日顧客接点なし</Badge> : <span className="whitespace-nowrap text-fu-muted">{ago(row.original.touched_at)}</span>,
    },
    {
      accessorKey: 'next_step',
      header: '次の一手',
      cell: ({ row }) => <span className="block max-w-60 truncate text-fu-muted">{row.original.next_step || '未記入'}</span>,
    },
  ], [allVisibleSelected, selectedIds, toggleAll, toggleRow, open, openOwner, agentDraftCounts]);

  const reactTable = useLegacyTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const applyView = (viewId: string) => {
    setSelectedViewId(viewId);
    setPage(1);
    const v = views.find((x) => x.id === viewId);
    if (!v) {
      setQuery(EMPTY_FILTER); setAppliedFilter(EMPTY_FILTER); return;
    }
    const f = v.filter?.rules ? v.filter : EMPTY_FILTER;
    setQuery(f); setAppliedFilter(f);
    const idx = SORTS.findIndex(([field, dir]) => field === v.sort?.field && dir === v.sort?.dir);
    if (idx >= 0) setSortIdx(idx);
  };

  const saveCurrentView = async () => {
    if (!newViewName.trim()) return;
    setNotice(''); setError('');
    try {
      const saved = await api<SavedView>('POST', '/views', {
        objectType: 'deal',
        name: newViewName.trim(),
        scope: newViewScope,
        filter: query,
        sort: { field: currentSort[0], dir: currentSort[1] },
      });
      setNewViewName('');
      await loadViews();
      setSelectedViewId(saved.id);
      setNotice(`ビュー「${saved.name}」を保存しました。`);
    } catch (e) { setError((e as Error).message); }
  };

  const deleteSelectedView = async () => {
    if (!selectedViewId) return;
    setNotice(''); setError('');
    try {
      await api('DELETE', `/views/${selectedViewId}`);
      setSelectedViewId(''); setQuery(EMPTY_FILTER); setAppliedFilter(EMPTY_FILTER);
      await loadViews();
      setNotice('保存ビューを削除しました。');
    } catch (e) { setError((e as Error).message); }
  };

  const runBulk = async (action: 'update' | 'archive') => {
    if (!chosenIds.length) return;
    if (action === 'archive' && !window.confirm(`選択した ${chosenIds.length} 件の商談をアーカイブしますか？`)) return;
    const patch: Record<string, unknown> = {};
    if (bulkStage) patch.stage = bulkStage;
    if (bulkCloseDate) patch.closeDate = bulkCloseDate;
    if (bulkNextStep.trim()) patch.nextStep = bulkNextStep.trim();
    if (bulkStage === 'lost' && bulkLostReason.trim()) patch.lostReason = bulkLostReason.trim();
    if (action === 'update' && !Object.keys(patch).length) { setError('一括更新する項目を1つ以上入力してください。'); return; }
    setBulkBusy(true); setError(''); setNotice('');
    try {
      const versions: Record<string, number> = {};
      for (const row of rows) {
        if (selectedIds[row.id]) versions[row.id] = row.version;
      }
      const r = await api<{ updated: string[]; failed: { id: string; message: string }[] }>('POST', '/deals/bulk', {
        ids: chosenIds, versions, action, ...(action === 'update' ? { patch } : {}),
      });
      setSelectedIds({}); setBulkStage(''); setBulkCloseDate(''); setBulkNextStep(''); setBulkLostReason('');
      await loadPage();
      setNotice(`${r.updated.length} 件を処理しました。${r.failed.length ? `（失敗 ${r.failed.length} 件）` : ''}`);
      if (r.failed.length) setError(r.failed.map((f) => f.message).slice(0, 3).join(' / '));
    } catch (e) { setError((e as Error).message); }
    finally { setBulkBusy(false); }
  };

  if (!result && !error) return <Loading error={error} />;
  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / pageSize));

  return (
    <>
      <Stale error={error} />
      {notice && <p role="status" className="mb-3 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs text-fu-ink">{notice}</p>}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <Segments label="状態で絞り込む" value={tab} onChange={(v) => { setTab(v); setPage(1); }} options={TABS.map(([id, label]) => ({ id, label }))} />
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select aria-label="保存ビュー" value={selectedViewId} onChange={(e) => applyView(e.target.value)} className={selectClass}>
            <option value="">すべての保存ビュー</option>
            {views.map((v) => <option key={v.id} value={v.id}>{v.scope === 'team' ? '［共有］' : ''}{v.name}</option>)}
          </select>
          {selectedViewId && <Button size="sm" onClick={() => void deleteSelectedView()}>削除</Button>}
          <Button size="sm" onClick={() => setFilterOpen((o) => !o)}>{filterOpen ? '条件を閉じる' : '条件ビルダー'}{appliedFilter.rules.length ? `（${appliedFilter.rules.length}）` : ''}</Button>
          <select aria-label="並び順" value={sortIdx} onChange={(e) => { setSortIdx(Number(e.target.value)); setPage(1); }} className={selectClass}>
            {SORTS.map(([, , label], idx) => <option key={label} value={idx}>{label}</option>)}
          </select>
          <SearchBox label="商談を探す" placeholder="商談・取引先・担当者" value={text} onChange={(v) => { setText(v); setPage(1); }} />
        </div>
      </div>

      {filterOpen && (
        <div className={cn(cardClass, 'mb-4 space-y-3 p-4 text-[13px]')}>
          <QueryBuilder fields={filterFields} query={query} onQueryChange={setQuery} />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-fu-line pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="sm" onClick={() => { setAppliedFilter(query); setPage(1); }}>条件を適用</Button>
              <Button size="sm" onClick={() => { setQuery(EMPTY_FILTER); setAppliedFilter(EMPTY_FILTER); setSelectedViewId(''); setPage(1); }}>クリア</Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input value={newViewName} onChange={(e) => setNewViewName(e.target.value)} placeholder="保存ビュー名" className={cn(inputClass, 'w-44')} maxLength={80} />
              {canCreateTeamView && (
                <select value={newViewScope} onChange={(e) => setNewViewScope(e.target.value as 'personal' | 'team')} className={selectClass}>
                  <option value="personal">個人</option>
                  <option value="team">チーム共有</option>
                </select>
              )}
              <Button size="sm" disabled={!newViewName.trim()} onClick={() => void saveCurrentView()}>ビューを保存</Button>
            </div>
          </div>
        </div>
      )}

      {chosenIds.length > 0 && (
        <div className={cn(cardClass, 'mb-3 flex flex-wrap items-center gap-2 px-4 py-2.5 text-xs')}>
          <span className="font-medium">{chosenIds.length} 件選択中</span>
          <select aria-label="一括ステージ" value={bulkStage} onChange={(e) => setBulkStage(e.target.value)} className={selectClass}>
            <option value="">ステージ変更なし</option>
            {(['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const).map((s) => <option key={s} value={s}>{stageLabel(s)}</option>)}
          </select>
          {bulkStage === 'lost' && <input value={bulkLostReason} onChange={(e) => setBulkLostReason(e.target.value)} placeholder="失注理由（必須）" className={cn(inputClass, 'w-40')} />}
          <input type="date" aria-label="一括完了予定日" value={bulkCloseDate} onChange={(e) => setBulkCloseDate(e.target.value)} className={cn(inputClass, 'w-36')} />
          <input value={bulkNextStep} onChange={(e) => setBulkNextStep(e.target.value)} placeholder="次の一手" className={cn(inputClass, 'w-44')} />
          <Button variant="primary" size="sm" disabled={bulkBusy} onClick={() => void runBulk('update')}>一括更新</Button>
          <Button size="sm" disabled={bulkBusy} onClick={() => void runBulk('archive')}>アーカイブ</Button>
          <Button size="sm" onClick={() => setSelectedIds({})}>選択解除</Button>
        </div>
      )}

      {!rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>条件に合う商談はありません。</Empty></div> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[960px]')}>
          <thead>
            {reactTable.getHeaderGroups().map((hg) => (
              <tr key={hg.id} className={table.head}>
                {hg.headers.map((h) => (
                  <th key={h.id} className={cn(table.th, h.id === 'amount' && 'text-right', h.id === 'select' && 'w-10')}>
                    {h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {reactTable.getRowModel().rows.map((r) => (
              <tr key={r.id} onClick={() => open(r.original.id)} className={cn(table.row, 'cursor-pointer hover:bg-fu-sunken')}>
                {r.getVisibleCells().map((cell) => (
                  <td key={cell.id} className={cn(table.td, cell.column.id === 'amount' && 'text-right')}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      <div className="mt-3 flex items-center justify-between text-xs text-fu-muted">
        <span>全 {result?.total ?? 0} 件（{page} / {totalPages} ページ）</span>
        <div className="flex gap-2">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>前へ</Button>
          <Button size="sm" disabled={!result?.hasMore} onClick={() => setPage((p) => p + 1)}>次へ</Button>
        </div>
      </div>

      {ownerDetail && <OwnerDrawer key={ownerDetail.id} ownerId={ownerDetail.id} ownerName={ownerDetail.name} deals={ownerDeals.length ? ownerDeals : rows} onClose={closeOwner} onOpenDeal={(dealId) => { setOwnerDetail(null); open(dealId); }} />}
    </>
  );
}
