import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, useData } from '@/lib/api';
import { ago, money, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, Empty, Loading, SearchBox, Stale, cardClass, table } from '@/ui/kit';
import { AccountDrawer } from './AccountDrawer';
import { AccountForm } from './AccountForm';
import { ArchiveToggle, RestoreDialog } from '@/ui/ArchiveControls';

const CUSTOMER_TYPE_LABEL: Record<string, string> = { prospect: '見込み', customer: '既存顧客', partner: 'パートナー', vendor: '仕入先', other: 'その他' };
const ACCOUNT_STATUS_META: Record<string, { label: string; tone: 'green' | 'yellow' | 'red' | 'plain' }> = {
  active: { label: '取引中', tone: 'green' },
  inactive: { label: '非稼働', tone: 'plain' },
  suspended: { label: '取引停止', tone: 'red' },
};

export function Accounts({ rev, changed, say, open, me }: ViewProps) {
  const [archived, setArchived] = useState(false);
  const { data, error, reload } = useData<Account[]>(archived ? '/accounts?archived=1' : '/accounts');
  const [text, setText] = useState(''); const [creating, setCreating] = useState(false); const [detailId, setDetailId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<Account | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;
  const t = text.trim().toLowerCase(); const rows = data.filter((a) => !t || `${a.name} ${a.industry} ${a.owner_name} ${a.account_code ?? ''} ${a.corporate_number ?? ''}`.toLowerCase().includes(t));
  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <SearchBox label="取引先を探す" placeholder="取引先・コード・法人番号・業種・担当者" value={text} onChange={setText} />
        <div className="flex flex-wrap items-center gap-2">
          <ArchiveToggle archived={archived} onChange={(v) => { setArchived(v); setRestoring(null); setDetailId(null); }} />
          <Button onClick={() => setCreating(true)}><Plus />取引先を追加</Button>
        </div>
      </div>
      {!rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>{archived ? 'アーカイブ済みの取引先はありません。' : '条件に合う取引先はありません。'}</Empty></div> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[800px]')}>
          <thead><tr className={table.head}><th className={table.th}>取引先</th><th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>進行中の商談</th><th className={cn(table.th, 'text-right')}>金額</th><th className={table.th}>最後の更新</th>{archived && <th className={cn(table.th, 'text-right')}>操作</th>}</tr></thead>
          <tbody>{rows.map((a) => (
            <tr key={a.id} onClick={archived ? undefined : () => setDetailId(a.id)} className={cn(table.row, !archived && 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
              <td className={table.td}><div className="flex flex-wrap items-center gap-1.5">{archived ? <span className="font-medium">{a.name}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setDetailId(a.id); }} className="text-left font-medium underline-offset-4 hover:underline">{a.name}</button>}{a.customer_type && <Badge tone="plain">{CUSTOMER_TYPE_LABEL[a.customer_type] ?? a.customer_type}</Badge>}{a.account_status && a.account_status !== 'active' && (() => { const m = ACCOUNT_STATUS_META[a.account_status] ?? { label: a.account_status, tone: 'plain' as const }; return <Badge tone={m.tone}>{m.label}</Badge>; })()}</div><p className="mt-0.5 text-xs text-fu-muted">{[a.account_code, a.corporate_number ? `法人番号 ${a.corporate_number}` : '', a.industry || '業種未記入'].filter(Boolean).join('・')}{archived && a.archived_at ? '・アーカイブ ' + when(a.archived_at) : ''}</p></td>
              <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={a.owner_id} name={a.owner_name} />{a.owner_name}</span></td>
              <td className={cn(table.td, 'text-right whitespace-nowrap tabular-nums')}>{a.stalled_count > 0 && <span className="mr-2"><Badge tone="red">停滞 {a.stalled_count}</Badge></span>}{a.open_count}件</td>
              <td className={cn(table.td, 'text-right font-medium whitespace-nowrap tabular-nums')}>{money(a.open_amount)}</td>
              <td className={cn(table.td, 'whitespace-nowrap text-fu-muted')}>{a.last_touched ? ago(a.last_touched) : 'なし'}</td>
              {archived && <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setRestoring(a)}>復元</Button></td>}
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {detailId && <AccountDrawer accountId={detailId} open={open} me={me} say={say} onChanged={changed} onClose={() => setDetailId(null)} />}
      {creating && <AccountForm account={null} onClose={() => setCreating(false)} onSaved={(name) => { setCreating(false); changed(); say(`「${name}」を保存しました。`); }} />}
      {restoring && <RestoreDialog title="取引先" name={restoring.name} version={restoring.version} endpoint={`/accounts/${restoring.id}/restore`} onClose={() => setRestoring(null)} onRestored={() => { const name = restoring.name; setRestoring(null); changed(); reload(); say(`「${name}」を復元しました。`); }} />}
    </>
  );
}
