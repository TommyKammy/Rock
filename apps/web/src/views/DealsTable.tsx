import { useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Deal, useData } from '@/lib/api';
import { ago, day, money, stageLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Empty, Loading, SearchBox, Segments, Stale, cardClass, selectClass, table } from '@/ui/kit';
import { OwnerLink } from '@/ui/OwnerLink';
import { OwnerDrawer } from '@/ui/OwnerDrawer';

const TABS: [string, string, (d: Deal) => boolean][] = [['open', '進行中', (d) => d.is_open], ['stalled', '停滞', (d) => d.is_stalled], ['overdue', '予定日超過', (d) => d.is_overdue], ['won', '受注', (d) => d.stage === 'won'], ['lost', '失注', (d) => d.stage === 'lost']];
const SORTS = { close: ['完了予定が近い順', (a: Deal, b: Deal) => a.close_date.localeCompare(b.close_date)], amount: ['金額が大きい順', (a: Deal, b: Deal) => b.amount - a.amount], quiet: ['長く止まっている順', (a: Deal, b: Deal) => b.quiet_days - a.quiet_days] } as const;

export function DealsTable({ owner, open, rev }: ViewProps) {
  const { data, error, reload } = useData<Deal[]>('/deals');
  const [tab, setTab] = useState('open'); const [text, setText] = useState(''); const [sort, setSort] = useState<keyof typeof SORTS>('close');
  const [ownerDetail, setOwnerDetail] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;
  const t = text.trim().toLowerCase();
  const base = data.filter((d) => (!owner || d.owner_id === owner) && (!t || `${d.name} ${d.account_name} ${d.owner_name}`.toLowerCase().includes(t)));
  const rows = base.filter(TABS.find((x) => x[0] === tab)![2]).sort(SORTS[sort][1]);
  const openOwner = (id: string, name: string) => setOwnerDetail({ id, name });
  const closeOwner = () => {
    const id = ownerDetail?.id; setOwnerDetail(null);
    if (id) setTimeout(() => { document.querySelector<HTMLButtonElement>('[data-owner-link="' + id + '"]')?.focus(); }, 0);
  };
  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Segments label="状態で絞り込む" value={tab} onChange={setTab} options={TABS.map(([id, label, f]) => ({ id, label: <>{label}<span className="text-xs text-fu-muted tabular-nums">{base.filter(f).length}</span></> }))} />
        <div className="flex min-w-0 flex-wrap gap-2">
          <select aria-label="並び順" value={sort} onChange={(e) => setSort(e.target.value as keyof typeof SORTS)} className={selectClass}>{Object.entries(SORTS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
          <SearchBox label="商談を探す" placeholder="商談・取引先・担当者" value={text} onChange={setText} />
        </div>
      </div>
      {!rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>条件に合う商談はありません。</Empty></div> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[960px]')}>
          <thead><tr className={table.head}>{['商談', '担当者', 'ステージ', '金額', '完了予定', '最後の更新', '次の一手'].map((h) => <th key={h} className={cn(table.th, h === '金額' && 'text-right')}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((d) => (
            <tr key={d.id} onClick={() => open(d.id)} className={cn(table.row, 'cursor-pointer hover:bg-fu-sunken')}>
              <td className={table.td}><button type="button" className="text-left font-medium underline-offset-4 hover:underline" onClick={(e) => { e.stopPropagation(); open(d.id); }}>{d.name}</button><p className="mt-0.5 text-xs text-fu-muted">{d.account_name}</p></td>
              <td className={cn(table.td, 'whitespace-nowrap')}><OwnerLink ownerId={d.owner_id} ownerName={d.owner_name} onOpen={openOwner} /></td>
              <td className={table.td}><Badge tone={d.stage === 'won' ? 'green' : d.stage === 'lost' ? 'plain' : 'blue'}>{stageLabel(d.stage)}</Badge></td>
              <td className={cn(table.td, 'text-right font-medium whitespace-nowrap tabular-nums')}>{money(d.amount)}</td>
              <td className={cn(table.td, 'whitespace-nowrap tabular-nums', d.is_overdue && 'font-medium text-fu-warning-text')}>{day(d.close_date)}{d.is_overdue && '（超過）'}</td>
              <td className={cn(table.td, 'whitespace-nowrap text-fu-muted')}>{d.is_stalled ? <Badge tone="red">{d.quiet_days}日顧客接点なし</Badge> : ago(d.touched_at)}</td>
              <td className={cn(table.td, 'max-w-60 truncate text-fu-muted')}>{d.next_step || '未記入'}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {ownerDetail && <OwnerDrawer key={ownerDetail.id} ownerId={ownerDetail.id} ownerName={ownerDetail.name} deals={data} onClose={closeOwner} onOpenDeal={(dealId) => { setOwnerDetail(null); open(dealId); }} />}
    </>
  );
}
