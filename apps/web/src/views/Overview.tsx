import { AlarmClock, Calendar, CalendarCheck, type LucideIcon, TrendingUp, Trophy } from 'lucide-react';
import { useEffect } from 'react';
import type { ViewProps } from '@/App';
import { type Deal, type Overview as Data, useData } from '@/lib/api';
import { useAgentDraftCounts } from '@/lib/useAgentDraftCounts';
import { OPEN_STAGES, ago, change, day, money, stageLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Card, Empty, Loading, Meter, Stale, Tile, cardClass } from '@/ui/kit';

export function Overview({ me, open, go, setOwner, rev }: ViewProps) {
  const { data, error, reload } = useData<Data>('/overview');
  const agentDraftCounts = useAgentDraftCounts(rev);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;
  const { kpi } = data;
  return (
    <>
      <Stale error={error} />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Kpi label="進行中" amount={kpi.open_amount} count={kpi.open_count} icon={TrendingUp} className="max-md:col-span-2" />
        <Kpi label={`${me.stallDays}日以上動きなし`} amount={kpi.stalled_amount} count={kpi.stalled_count} icon={AlarmClock} alert />
        <Kpi label="完了予定日を超過" amount={kpi.overdue_amount} count={kpi.overdue_count} icon={Calendar} alert />
        <Kpi label="今月に完了予定" amount={kpi.closing_amount} count={kpi.closing_count} icon={CalendarCheck} />
        <Kpi label="今月の受注" amount={kpi.won_amount} count={kpi.won_count} icon={Trophy} />
      </dl>
      <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        <div className="grid min-w-0 gap-4">
          {me.isManager && <Members me={me} data={data} pick={(id) => { setOwner(id); go('board'); }} />}
          <StageBars data={data} />
          <Moves data={data} open={open} />
        </div>
        <Attention deals={data.attention} total={kpi} me={me} draftCounts={agentDraftCounts} open={open} />
      </div>
    </>
  );
}

function Kpi({ label, amount, count, icon, alert, className }: { label: string; amount: number; count: number; icon: LucideIcon; alert?: boolean; className?: string }) {
  const hot = alert && count > 0;
  return (
    <div className={cn(cardClass, 'p-4', className)}>
      <dt className="flex items-center gap-2 text-[13px] leading-4 font-medium text-fu-body"><Tile icon={icon} tone={hot ? 'red' : 'plain'} className="size-7 md:max-xl:hidden" />{label}</dt>
      <dd className="mt-3 text-[22px] leading-7 font-medium tracking-[-0.02em] whitespace-nowrap tabular-nums">{money(amount)}</dd>
      <dd className={cn('mt-0.5 text-xs font-medium', hot ? 'text-fu-negative-text' : 'text-fu-muted')}>{count}件</dd>
    </div>
  );
}

function Members({ me, data, pick }: { me: ViewProps['me']; data: Data; pick: (id: string) => void }) {
  const rows = me.team.map((u) => ({ u, cells: OPEN_STAGES.map((s) => data.members.find((m) => m.owner_id === u.id && m.stage === s.id)) }))
    .filter((r) => r.u.id !== me.user.id || r.cells.some(Boolean)).filter((r) => r.cells.some(Boolean) || r.u.role.includes('担当'));
  const max = Math.max(1, ...data.members.map((m) => m.amount));
  const heat = (a: number) => (a / max > 0.66 ? 'bg-fu-series-2/45' : a / max > 0.33 ? 'bg-fu-series-2/28' : 'bg-fu-series-2/12');
  return (
    <Card title="担当者ごとの案件" note="色が濃いほど金額が大きい。名前を押すと、その人のボードを開きます">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-separate border-spacing-1 text-[13px]">
          <thead><tr className="text-xs text-fu-muted"><th className="pb-1 text-left font-medium">担当者</th>{OPEN_STAGES.map((s) => <th key={s.id} className="pb-1 font-medium">{s.label}</th>)}<th className="pb-1 text-right font-medium">合計</th><th className="pb-1 text-right font-medium">最後の更新</th></tr></thead>
          <tbody>{rows.map(({ u, cells }) => {
            const stalled = cells.reduce((a, c) => a + (c?.stalled_count ?? 0), 0); const last = cells.map((c) => c?.last_touched ?? '').sort().at(-1);
            return (
              <tr key={u.id}>
                <th className="text-left font-medium"><button type="button" onClick={() => pick(u.id)} className="flex items-center gap-2 rounded-fu-xs py-1 pr-2 whitespace-nowrap underline-offset-4 hover:underline"><Avatar id={u.id} name={u.name} />{u.name}</button></th>
                {cells.map((c, i) => (
                  <td key={OPEN_STAGES[i].id} className={cn('h-12 rounded-fu-sm px-1.5 text-center leading-4', c ? heat(c.amount) : 'bg-fu-sunken text-xs text-fu-muted')}>
                    {c ? <><span className="block font-medium tabular-nums">{money(c.amount)}</span><span className="text-[11px] text-fu-body">{c.count}件{c.stalled_count > 0 && <b className="ml-1 rounded-full bg-fu-negative-soft px-1.5 font-medium text-fu-negative-text">停滞{c.stalled_count}</b>}</span></> : 'なし'}
                  </td>
                ))}
                <td className="pl-2 text-right font-medium whitespace-nowrap tabular-nums">{money(cells.reduce((a, c) => a + (c?.amount ?? 0), 0))}</td>
                <td className={cn('pl-2 text-right text-xs whitespace-nowrap', stalled > 1 ? 'font-medium text-fu-negative-text' : 'text-fu-muted')}>{last ? ago(last) : 'なし'}</td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
    </Card>
  );
}

function StageBars({ data }: { data: Data }) {
  const of = (id: string) => data.stages.find((s) => s.stage === id) ?? { count: 0, amount: 0, stalled_count: 0, stalled_amount: 0 };
  const max = Math.max(1, ...data.stages.map((s) => s.amount));
  return (
    <Card title="ステージごとの金額" note="赤い斜線は、動きが止まっている分">
      <ol className="grid grid-cols-2 gap-3 sm:grid-cols-4">{OPEN_STAGES.map((s) => {
        const x = of(s.id); const live = x.amount - x.stalled_amount;
        return (
          <li key={s.id} className="flex flex-col">
            <p className="text-[13px] text-fu-muted">{s.label}</p><p className="text-lg leading-7 font-medium tracking-[-0.02em] tabular-nums">{money(x.amount)}</p>
            <p className="text-xs text-fu-muted">{x.count}件{x.stalled_count > 0 && <span className="text-fu-negative-text">（停滞 {x.stalled_count}件・{money(x.stalled_amount)}）</span>}</p>
            <div aria-hidden="true" className="mt-auto pt-3"><div className="flex h-36 flex-col justify-end gap-1 rounded-fu-md bg-fu-sunken p-1.5">
              {x.stalled_amount > 0 && <div style={{ height: `${(x.stalled_amount / max) * 100}%` }} className="hatch min-h-1 rounded-fu-xs" />}
              {live > 0 && <div style={{ height: `${(live / max) * 100}%` }} className="min-h-1 rounded-fu-xs bg-fu-series-2" />}
            </div></div>
          </li>
        );
      })}</ol>
    </Card>
  );
}

const rowClass = 'flex w-full gap-3 rounded-fu-md px-2 py-3 text-left hover:bg-fu-sunken focus-visible:-outline-offset-2';

function Attention({ deals, total, me, draftCounts, open }: { deals: Deal[]; total: Data['kpi']; me: ViewProps['me']; draftCounts: Record<string, number>; open: (id: string) => void }) {
  return (
    <Card title="確認したい商談" note={`${me.stallDays}日以上動きがない、または完了予定日を過ぎた商談。長く止まっている順`}>
      {!deals.length && <Empty>止まっている商談はありません。</Empty>}
      <ul className="-mx-2 -my-2 divide-y divide-fu-line">{deals.map((d) => (
        <li key={d.id}>
          <button type="button" onClick={() => open(d.id)} className={cn(rowClass, 'items-start')}>
            <Tile icon={d.is_stalled ? AlarmClock : Calendar} tone={d.is_stalled ? 'red' : 'yellow'} />
            <span className="min-w-0 flex-1">
              <span className="flex items-start justify-between gap-2 text-[13px] leading-[18px] font-medium"><span className="flex min-w-0 flex-wrap items-center gap-1.5"><span>{d.account_name}・{d.name}</span>{(draftCounts[d.id] ?? 0) > 0 && <Badge tone="blue">AI下書き {draftCounts[d.id]}件</Badge>}</span><span className="shrink-0 tabular-nums">{money(d.amount)}</span></span>
              <span className="mt-1 block text-xs text-fu-muted">{d.owner_name}・{stageLabel(d.stage)}・完了予定 <span className={d.is_overdue ? 'text-fu-warning-text' : ''}>{day(d.close_date)}{d.is_overdue && '（超過）'}</span></span>
              <span className="mt-2 flex items-center gap-2.5"><Meter value={Math.min(1, d.quiet_days / 30)} tone={d.is_stalled ? 'red' : 'yellow'} /><span className={cn('text-xs font-medium', d.is_stalled ? 'text-fu-negative-text' : 'text-fu-muted')}>{d.quiet_days ? `${d.quiet_days}日顧客接点なし` : '今日更新'}</span></span>
              <span className="mt-1.5 block truncate text-xs text-fu-muted">{d.next_step ? `次の一手：${d.next_step}` : '次の一手が未記入'}</span>
            </span>
          </button>
        </li>
      ))}</ul>
      {total.stalled_count + total.overdue_count > 50 && deals.length === 50 && <p className="pt-4 text-xs text-fu-muted">先頭の50件を表示しています。残りは商談一覧で確認できます。</p>}
    </Card>
  );
}

function Moves({ data, open }: { data: Data; open: (id: string) => void }) {
  return (
    <Card title="この7日間の動き">
      {!data.moves.length && <Empty>この7日間の動きはありません。</Empty>}
      <ul className="-mx-2 -my-2 grid gap-x-4 md:grid-cols-2">{data.moves.map((m) => (
        <li key={m.id} className="min-w-0 border-b border-fu-line">
          <button type="button" onClick={() => open(m.deal_id)} className={cn(rowClass, 'items-center py-2.5')}>
            <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{m.account_name}・{m.name}</span><span className="mt-0.5 block text-xs text-fu-muted">{m.owner_name}・{ago(m.created_at)}</span></span>
            <Badge tone={m.new_value === 'won' ? 'green' : m.new_value === 'lost' ? 'red' : m.kind === 'close_date' ? 'yellow' : m.kind === 'stage' ? 'blue' : 'plain'}>{change(m.kind, m.old_value, m.new_value)}</Badge>
          </button>
        </li>
      ))}</ul>
    </Card>
  );
}
