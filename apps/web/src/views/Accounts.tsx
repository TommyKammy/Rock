import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, useData } from '@/lib/api';
import { ago, money } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, Empty, Loading, SearchBox, Stale, cardClass, table } from '@/ui/kit';
import { AccountDrawer } from './AccountDrawer';
import { AccountForm } from './AccountForm';

export function Accounts({ rev, changed, say, open, me }: ViewProps) {
  const { data, error, reload } = useData<Account[]>('/accounts');
  const [text, setText] = useState(''); const [creating, setCreating] = useState(false); const [detailId, setDetailId] = useState<string | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;
  const t = text.trim().toLowerCase(); const rows = data.filter((a) => !t || `${a.name} ${a.industry} ${a.owner_name}`.toLowerCase().includes(t));
  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <SearchBox label="取引先を探す" placeholder="取引先・業種・担当者" value={text} onChange={setText} />
        <Button onClick={() => setCreating(true)}><Plus />取引先を追加</Button>
      </div>
      {!rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>条件に合う取引先はありません。</Empty></div> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[800px]')}>
          <thead><tr className={table.head}><th className={table.th}>取引先</th><th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>進行中の商談</th><th className={cn(table.th, 'text-right')}>金額</th><th className={table.th}>最後の更新</th></tr></thead>
          <tbody>{rows.map((a) => (
            <tr key={a.id} onClick={() => setDetailId(a.id)} className={cn(table.row, 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
              <td className={table.td}><button type="button" onClick={(e) => { e.stopPropagation(); setDetailId(a.id); }} className="text-left font-medium underline-offset-4 hover:underline">{a.name}</button><p className="mt-0.5 text-xs text-fu-muted">{a.industry || '業種未記入'}</p></td>
              <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={a.owner_id} name={a.owner_name} />{a.owner_name}</span></td>
              <td className={cn(table.td, 'text-right whitespace-nowrap tabular-nums')}>{a.stalled_count > 0 && <span className="mr-2"><Badge tone="red">停滞 {a.stalled_count}</Badge></span>}{a.open_count}件</td>
              <td className={cn(table.td, 'text-right font-medium whitespace-nowrap tabular-nums')}>{money(a.open_amount)}</td>
              <td className={cn(table.td, 'whitespace-nowrap text-fu-muted')}>{a.last_touched ? ago(a.last_touched) : 'なし'}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {detailId && <AccountDrawer accountId={detailId} open={open} me={me} say={say} onChanged={changed} onClose={() => setDetailId(null)} />}
      {creating && <AccountForm account={null} onClose={() => setCreating(false)} onSaved={(name) => { setCreating(false); changed(); say(`「${name}」を保存しました。`); }} />}
    </>
  );
}
