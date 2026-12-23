import { useEffect, useMemo, useState } from 'react';
import { Building2, Calendar, CalendarCheck, Target, TrendingUp, Trophy, type LucideIcon } from 'lucide-react';
import type { ViewProps } from '@/App';
import { api, useData } from '@/lib/api';
import { CHART_TEXT, baseChartOption, categoryAxis, chartLegend, compactYen, valueAxis } from '@/lib/chart-theme';
import { day, money, stageLabel, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, Card, Empty, Loading, Stale, Tile, cardClass, inputClass, table } from '@/ui/kit';
import { EChart } from '@/ui/EChart';

// Forecast API types are defined locally so this view can be mounted without touching the shared API client.
type ForecastStage = 'contact' | 'discovery' | 'proposal' | 'negotiation' | 'won' | 'lost';
type ForecastData = {
  probabilityByStage: Record<ForecastStage, number>;
  summary: { open_count: number; open_amount?: number; weighted_amount?: number };
  byMonth: { period: string; count: number; amount?: number; weighted_amount?: number }[];
  byOwner: { owner_id: string; owner_name: string; count: number; amount?: number; weighted_amount?: number }[];
  byStage: { stage: ForecastStage; count: number; amount?: number; probability: number; weighted_amount?: number }[];
};
type SnapshotSummary = { id: string; captured_at: string; captured_by_name: string | null; label: string; row_count: number; total_amount?: number; weighted_amount?: number };
type SnapshotRow = { deal_id: string; account_name: string | null; owner_id: string; owner_name: string; stage: ForecastStage; amount?: number; probability: number; weighted_amount?: number; close_date: string; period: string };
type SnapshotDetail = SnapshotSummary & { rows: SnapshotRow[] };
type CreatedSnapshot = { id: string; captured_at: string; label: string; row_count: number; total_amount?: number; weighted_amount?: number };

const periodLabel = (period: string) => { const [y, m] = period.split('-'); return y && m ? `${y}年${Number(m)}月` : period; };
const yen = (v: number | undefined) => (typeof v === 'number' ? money(v) : '—');
const snapshotTitle = (label: string) => label || '（無題のスナップショット）';

export function Forecast({ me, rev, say }: ViewProps) {
  const { data, error, reload } = useData<ForecastData>('/forecast');
  const { data: snapshots, error: snapshotsError, reload: reloadSnapshots } = useData<SnapshotSummary[]>('/forecast/snapshots');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SnapshotDetail | null>(null);
  const [detailError, setDetailError] = useState('');
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => { if (rev) { reload(); reloadSnapshots(); } }, [rev, reload, reloadSnapshots]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); setDetailError(''); setDetailLoading(false); return; }
    const ac = new AbortController();
    setDetail(null); setDetailError(''); setDetailLoading(true);
    api<SnapshotDetail>('GET', `/forecast/snapshots/${selectedId}`, undefined, ac.signal).then((d) => {
      setDetail(d); setDetailLoading(false);
    }, (e: unknown) => {
      if ((e as { name?: string }).name === 'AbortError') return;
      setDetailError((e as Error).message); setDetailLoading(false);
    });
    return () => ac.abort();
  }, [selectedId, snapshots]);

  const canCapture = Boolean(me.isManager || me.isAdmin);
  const capture = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const created = await api<CreatedSnapshot>('POST', '/forecast/snapshots', { label });
      setLabel('');
      setSelectedId(created.id);
      reloadSnapshots();
      say(created.row_count ? `予測スナップショットを保存しました（${created.row_count}件）` : '予測スナップショットを保存しました');
    } catch (e) {
      say((e as Error).message, true);
    } finally { setSaving(false); }
  };

  if (!data) return <Loading error={error} />;
  const { summary, byMonth, byOwner, byStage } = data;
  const showAmount = typeof summary.open_amount === 'number' && typeof summary.weighted_amount === 'number';
  return (
    <>
      <Stale error={error} />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <SummaryCard label="進行中の商談" value={`${summary.open_count}件`} icon={TrendingUp} />
        {showAmount && <SummaryCard label="進行中金額" value={yen(summary.open_amount)} icon={Calendar} />}
        {showAmount && <SummaryCard label="加重予測額" value={yen(summary.weighted_amount)} icon={Trophy} accent />}
      </dl>
      <p className="mt-2 text-xs leading-5 text-fu-muted">加重予測額は、商談ごとに「金額 × ステージ確率」を四捨五入して合計した値です。受注・失注・アーカイブ済みの商談は進行中の集計に含めません。</p>
      <div className="mt-4"><QuotaPanel me={me} rev={rev} say={say} /></div>

      <div className="mt-4 grid items-start gap-4 xl:grid-cols-2">
        <Card title="ステージ別の見通し" note="ステージ確率と、その確率で加重した金額">
          {!byStage.length ? <Empty>進行中の商談はありません。</Empty> : (
            <>
            <StageOutlookChart rows={byStage} showAmount={showAmount} />
            <details className="mt-3 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary>
            <div className="mt-2 overflow-x-auto"><table className={cn(table.table, 'min-w-[420px]')}>
              <thead><tr className={table.head}>
                <th className={table.th}>ステージ</th><th className={table.th}>確率</th><th className={cn(table.th, 'text-right')}>件数</th>
                {showAmount && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>加重額</th>
              </tr></thead>
              <tbody>{byStage.map((s) => (
                <tr key={s.stage} className={table.row}>
                  <td className={table.td}><Badge tone="blue">{stageLabel(s.stage)}</Badge></td>
                  <td className={cn(table.td, 'tabular-nums')}>{s.probability}%</td>
                  <td className={cn(table.td, 'text-right tabular-nums')}>{s.count}件</td>
                  {showAmount && <td className={cn(table.td, 'text-right tabular-nums')}>{yen(s.amount)}</td>}
                  <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{yen(s.weighted_amount)}</td>
                </tr>
              ))}</tbody>
            </table></div>
            </details>
            </>
          )}
        </Card>
        <Card title="月別の見通し" note="完了予定月ごと。進行中の商談のみ">
          {!byMonth.length ? <Empty>進行中の商談はありません。</Empty> : (
            <>
            <MonthOutlookChart rows={byMonth} showAmount={showAmount} />
            <details className="mt-3 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary>
            <div className="mt-2 overflow-x-auto"><table className={cn(table.table, 'min-w-[420px]')}>
              <thead><tr className={table.head}>
                <th className={table.th}>完了予定月</th><th className={cn(table.th, 'text-right')}>件数</th>
                {showAmount && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>加重額</th>
              </tr></thead>
              <tbody>{byMonth.map((m) => (
                <tr key={m.period} className={table.row}>
                  <td className={cn(table.td, 'font-medium tabular-nums')}>{periodLabel(m.period)}</td>
                  <td className={cn(table.td, 'text-right tabular-nums')}>{m.count}件</td>
                  {showAmount && <td className={cn(table.td, 'text-right tabular-nums')}>{yen(m.amount)}</td>}
                  <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{yen(m.weighted_amount)}</td>
                </tr>
              ))}</tbody>
            </table></div>
            </details>
            </>
          )}
        </Card>
      </div>

      <div className="mt-4">
        <Card title="担当者別の見通し" note="自分に見える進行中商談だけを担当者ごとに集計">
          {!byOwner.length ? <Empty>進行中の商談はありません。</Empty> : (
            <>
            <OwnerOutlookChart rows={byOwner} showAmount={showAmount} />
            <details className="mt-3 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary>
            <div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[560px]')}>
              <thead><tr className={table.head}>
                <th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>件数</th>
                {showAmount && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>加重額</th>
              </tr></thead>
              <tbody>{byOwner.map((o) => (
                <tr key={o.owner_id} className={table.row}>
                  <td className={table.td}><span className="flex items-center gap-2 font-medium"><Avatar id={o.owner_id} name={o.owner_name} />{o.owner_name}</span></td>
                  <td className={cn(table.td, 'text-right tabular-nums')}>{o.count}件</td>
                  {showAmount && <td className={cn(table.td, 'text-right tabular-nums')}>{yen(o.amount)}</td>}
                  <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{yen(o.weighted_amount)}</td>
                </tr>
              ))}</tbody>
            </table></div>
            </details>
            </>
          )}
        </Card>
      </div>

      <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
        <Card title="予測スナップショット" note="撮影時点の金額と確率を保存します。一覧と合計は、閲覧者ごとに現在見える行から計算し直します">
          {canCapture ? (
            <div className="mb-4 flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1"><span className="mb-1 block text-xs text-fu-muted">ラベル（任意・100文字まで）</span>
                <input aria-label="スナップショットのラベル" className={inputClass} maxLength={100} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="例：東日本 週次予測" disabled={saving} /></label>
              <Button variant="primary" onClick={() => { void capture(); }} disabled={saving} className="disabled:opacity-50"><CalendarCheck />{saving ? '保存しています…' : 'この時点で撮影'}</Button>
            </div>
          ) : <p className="mb-4 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs text-fu-muted">スナップショットの撮影はマネージャー以上のみ可能です。自分の担当範囲のスナップショットは閲覧できます。</p>}
          <Stale error={snapshotsError} />
          {!snapshots ? <Loading error={snapshotsError} /> : !snapshots.length ? <Empty>まだ閲覧できるスナップショットはありません。</Empty> : (
            <ul className="-mx-2 -my-2 divide-y divide-fu-line">
              {snapshots.map((s) => (
                <li key={s.id}>
                  <button type="button" onClick={() => setSelectedId(s.id)} aria-pressed={selectedId === s.id}
                    className={cn('flex w-full items-start gap-3 rounded-fu-md px-2 py-3 text-left hover:bg-fu-sunken focus-visible:-outline-offset-2', selectedId === s.id && 'bg-fu-selected')}>
                    <Tile icon={Calendar} tone="plain" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-start justify-between gap-2">
                        <span className="min-w-0 truncate text-[13px] font-medium">{snapshotTitle(s.label)}</span>
                        <span className="shrink-0 text-xs text-fu-muted tabular-nums">{when(s.captured_at)}</span>
                      </span>
                      <span className="mt-1 block text-xs text-fu-muted">{s.captured_by_name ?? '撮影者不明'}・{s.row_count}件</span>
                      {typeof s.total_amount === 'number' && (
                        <span className="mt-1 block text-[13px] tabular-nums">{money(s.total_amount)}
                          {typeof s.weighted_amount === 'number' && <span className="ml-2 text-xs text-fu-muted">加重 {money(s.weighted_amount)}</span>}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="スナップショットの明細" note="選んだスナップショットのうち、いま自分に見える行だけを表示します">
          {!selectedId ? <Empty>一覧からスナップショットを選ぶと、その時点の明細を表示します。</Empty>
            : detailError ? <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-sm text-fu-negative-text">明細を読み込めませんでした：{detailError}</p>
            : detailLoading || !detail ? <Loading error={detailError} />
            : (
              <>
                <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                  <div><h3 className="text-sm font-medium">{snapshotTitle(detail.label)}</h3>
                    <p className="mt-0.5 text-xs text-fu-muted">{when(detail.captured_at)}・{detail.captured_by_name ?? '撮影者不明'}・{detail.row_count}件</p></div>
                  {typeof detail.total_amount === 'number' && (
                    <p className="text-right text-sm font-medium tabular-nums">{money(detail.total_amount)}
                      <span className="block text-xs font-normal text-fu-muted">加重 {yen(detail.weighted_amount)}</span></p>
                  )}
                </div>
                {!detail.rows.length ? <Empty>表示できる行がありません。</Empty> : (
                  <div className="overflow-x-auto"><table className={cn(table.table, 'min-w-[780px]')}>
                    <thead><tr className={table.head}>
                      <th className={table.th}>担当者</th><th className={table.th}>取引先</th><th className={table.th}>ステージ</th>
                      <th className={table.th}>完了予定</th><th className={table.th}>対象月</th><th className={cn(table.th, 'text-right')}>確率</th>
                      {typeof detail.rows[0]?.amount === 'number' && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>加重額</th>
                    </tr></thead>
                    <tbody>{detail.rows.map((r) => (
                      <tr key={r.deal_id} className={table.row}>
                        <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={r.owner_id} name={r.owner_name} />{r.owner_name}</span></td>
                        <td className={table.td}>{r.account_name ?? <span className="text-fu-muted">（取引先なし）</span>}</td>
                        <td className={table.td}><Badge tone="blue">{stageLabel(r.stage)}</Badge></td>
                        <td className={cn(table.td, 'whitespace-nowrap tabular-nums')}>{day(r.close_date)}</td>
                        <td className={cn(table.td, 'whitespace-nowrap tabular-nums')}>{periodLabel(r.period)}</td>
                        <td className={cn(table.td, 'text-right tabular-nums')}>{r.probability}%</td>
                        {typeof r.amount === 'number' && <td className={cn(table.td, 'text-right tabular-nums')}>{money(r.amount)}</td>}
                        <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{yen(r.weighted_amount)}</td>
                      </tr>
                    ))}</tbody>
                  </table></div>
                )}
              </>
            )}
        </Card>
      </div>
    </>
  );
}

function SummaryCard({ label, value, icon, accent }: { label: string; value: string; icon: LucideIcon; accent?: boolean }) {
  return (
    <div className={cn(cardClass, 'p-4', accent && 'border-fu-line-strong')}>
      <dt className="flex items-center gap-2 text-[13px] leading-4 font-medium text-fu-body"><Tile icon={icon} tone={accent ? 'blue' : 'plain'} className="size-7 md:max-xl:hidden" />{label}</dt>
      <dd className="mt-3 text-[22px] leading-7 font-medium tracking-[-0.02em] whitespace-nowrap tabular-nums">{value}</dd>
    </div>
  );
}
type QuotaRow = { owner_id: string; owner_name: string; quota_amount: number | null; won_amount: number; won_count: number; weighted_open: number; open_count: number; landing_amount: number; gap_amount: number | null };
type QuotaData = { month: string; rows: QuotaRow[]; totals: { quota_amount: number; quota_owners: number; won_amount: number; weighted_open: number; landing_amount: number; gap_amount: number | null } };

function QuotaPanel({ me, rev, say }: { me: ViewProps['me']; rev: number; say: ViewProps['say'] }) {
  const [month, setMonth] = useState('');
  const { data, error, reload } = useData<QuotaData>('/quotas' + (month ? '?month=' + encodeURIComponent(month) : ''), { preserveDataAcross: ['month'] });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  useEffect(() => { setDrafts({}); }, [data?.month]);
  const monthPending = Boolean(month) && data !== undefined && data.month !== month;
  // Never edit the previously displayed month's rows under a newly selected month when its load failed or is still in flight.
  const canEdit = Boolean(me.isManager || me.isAdmin) && !monthPending;
  const picker = (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
      <label className="text-xs text-fu-muted">対象月 <input aria-label="目標の対象月" type="month" value={month || data?.month || ''} onChange={(e) => setMonth(e.target.value)} className={cn(inputClass, 'ml-2 w-auto')} /></label>
      {month && <Button size="sm" onClick={() => setMonth('')}>今月に戻す</Button>}
    </div>
  );
  if (!data) return (
    <Card title="目標と着地見込み（予実）" note="対象月の受注済み金額（完了予定日ベース）＋進行中の加重予測を着地見込みとし、目標との差額を表示します">
      {picker}
      <Loading error={error} />
    </Card>
  );
  const save = async (row: QuotaRow) => {
    if (monthPending) return;
    const raw = drafts[row.owner_id]; const textValue = raw === undefined ? (row.quota_amount === null ? '' : String(row.quota_amount / 10_000)) : raw.trim();
    let amount: number | null = null;
    if (textValue !== '') {
      const man = Number(textValue);
      if (!Number.isFinite(man) || man < 0) { say('目標は0以上の金額を入力してください。', true); return; }
      amount = Math.round(man * 10_000);
    }
    setBusy(row.owner_id);
    try {
      await api('PUT', '/quotas', { month: data.month, ownerId: row.owner_id, amount });
      setDrafts((d) => { const n = { ...d }; delete n[row.owner_id]; return n; });
      reload(); say(row.owner_name + 'の' + periodLabel(data.month) + '目標を' + (amount === null ? '未設定にしました。' : '更新しました。'));
    } catch (e) { say((e as Error).message, true); }
    finally { setBusy(''); }
  };
  const totalGap = data.totals.gap_amount;
  return (
    <Card title="目標と着地見込み（予実）" note="対象月の受注済み金額（完了予定日ベース）＋進行中の加重予測を着地見込みとし、目標との差額を表示します">
      {picker}
      <Stale error={error} />
      {monthPending && (
        <p role="status" className="mb-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">
          {error
            ? '対象月 ' + month + ' の目標を取得できませんでした。表示中の表は ' + data.month + ' のデータであり、編集できません。別の月を選ぶか再読み込みしてください。'
            : '対象月 ' + month + ' の目標を読み込んでいます。表示中の表は ' + data.month + ' のデータであり、読み込みが終わるまで編集できません。'}
        </p>
      )}
      {data.rows.length === 0 ? <Empty>対象となる担当者がいません。</Empty> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[820px]')}>
          <thead><tr className={table.head}>
            <th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>目標</th><th className={cn(table.th, 'text-right')}>受注済み</th><th className={cn(table.th, 'text-right')}>進行中 加重</th><th className={cn(table.th, 'text-right')}>着地見込み</th><th className={cn(table.th, 'text-right')}>差額</th>
          </tr></thead>
          <tbody>
            {data.rows.map((r) => {
              const editing = canEdit;
              const draft = drafts[r.owner_id] ?? (r.quota_amount === null ? '' : String(r.quota_amount / 10_000));
              const dirty = drafts[r.owner_id] !== undefined;
              const gap = r.gap_amount;
              return (
                <tr key={r.owner_id} className={table.row}>
                  <td className={table.td}><span className="flex items-center gap-2 font-medium"><Avatar id={r.owner_id} name={r.owner_name} />{r.owner_name}</span></td>
                  <td className={cn(table.td, 'text-right')}>
                    {editing ? (
                      <span className="inline-flex items-center justify-end gap-1">
                        <input aria-label={r.owner_name + 'の目標（万円）'} type="number" min={0} step="any" inputMode="decimal" value={draft} onChange={(e) => setDrafts((d) => ({ ...d, [r.owner_id]: e.target.value }))} placeholder="未設定" className={cn(inputClass, 'w-28 text-right tabular-nums')} />万円
                        {dirty && <Button size="sm" variant="primary" disabled={busy === r.owner_id} onClick={() => void save(r)}>{busy === r.owner_id ? '保存中' : '保存'}</Button>}
                      </span>
                    ) : (r.quota_amount === null ? '—' : money(r.quota_amount))}
                  </td>
                  <td className={cn(table.td, 'text-right tabular-nums')}>{money(r.won_amount)}<span className="ml-1 text-xs text-fu-muted">({r.won_count}件)</span></td>
                  <td className={cn(table.td, 'text-right tabular-nums')}>{money(r.weighted_open)}<span className="ml-1 text-xs text-fu-muted">({r.open_count}件)</span></td>
                  <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{money(r.landing_amount)}</td>
                  <td className={cn(table.td, 'text-right font-medium tabular-nums', gap === null ? 'text-fu-muted' : gap < 0 ? 'text-fu-negative-text' : 'text-fu-positive-text')}>{gap === null ? '—' : (gap > 0 ? '+' : '') + money(gap)}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot><tr className="border-t border-fu-line-strong bg-fu-sunken/60">
            <td className={cn(table.td, 'font-medium')}>合計{data.totals.quota_owners ? '（目標設定 ' + data.totals.quota_owners + '名）' : ''}</td>
            <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{data.totals.quota_owners ? money(data.totals.quota_amount) : '—'}</td>
            <td className={cn(table.td, 'text-right tabular-nums')}>{money(data.totals.won_amount)}</td>
            <td className={cn(table.td, 'text-right tabular-nums')}>{money(data.totals.weighted_open)}</td>
            <td className={cn(table.td, 'text-right font-medium tabular-nums')}>{money(data.totals.landing_amount)}</td>
            <td className={cn(table.td, 'text-right font-medium tabular-nums', totalGap === null ? 'text-fu-muted' : totalGap < 0 ? 'text-fu-negative-text' : 'text-fu-positive-text')}>{totalGap === null ? '—' : (totalGap > 0 ? '+' : '') + money(totalGap)}</td>
          </tr></tfoot>
        </table></div>
      )}
      <p className="mt-2 text-xs leading-5 text-fu-muted">目標はマネージャー以上が自分の表示範囲（自分と部下）の担当者ごとに設定できます。受注済みは当月に完了予定日がある受注商談、進行中 加重は当月に完了予定日がある進行中商談のステージ確率による加重額です。差額がマイナスなら目標に対して不足です。</p>
    </Card>
  );
}

function ChartPickNote({ label, children, onClear }: { label: string; children: React.ReactNode; onClear: () => void }) {
  return (
    <div role="status" aria-live="polite" className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fu-body">
      <span className="font-medium">選択中: {label}</span><span className="text-fu-muted">{children}</span>
      <button type="button" onClick={onClear} className="text-fu-muted underline underline-offset-2 hover:text-fu-ink">選択を解除</button>
    </div>
  );
}

function StageOutlookChart({ rows, showAmount }: { rows: ForecastData['byStage']; showAmount: boolean }) {
  const [picked, setPicked] = useState<string | null>(null);
  const option = useMemo(() => {
    const labels = rows.map((s) => stageLabel(s.stage));
    const series = showAmount ? [
      { name: '見込み金額', type: 'bar', data: rows.map((s) => s.amount ?? 0), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0] } },
      { name: '加重予測額', type: 'bar', data: rows.map((s) => s.weighted_amount ?? 0), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0] } },
    ] : [{ name: '件数', type: 'bar', data: rows.map((s) => s.count), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0], color: '#4d98fe' }, label: { show: true, position: 'top', color: CHART_TEXT, fontSize: 11 } }];
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: showAmount ? (v: unknown) => money(Number(v)) : (v: unknown) => String(v) + '件' },
      legend: showAmount ? chartLegend() : undefined, grid: { left: 4, right: 10, top: 20, bottom: showAmount ? 28 : 8, containLabel: true },
      xAxis: categoryAxis(labels), yAxis: showAmount ? valueAxis({ axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => compactYen(v) } }) : valueAxis({ minInterval: 1 }),
      series,
    };
  }, [rows, showAmount]);
  const current = picked ? rows.find((s) => stageLabel(s.stage) === picked) : null;
  return (
    <div>
      <EChart option={option} className="h-[250px] w-full" ariaLabel="ステージ別の見通しを示す棒グラフ。ステージごとの金額と加重予測額（金額が非表示の場合は件数）を表示します。" onSelect={(p) => { if (p.name && rows.some((s) => stageLabel(s.stage) === p.name)) setPicked(p.name); }} fallbackText={rows.map((s) => stageLabel(s.stage) + '：' + s.count + '件' + (showAmount ? '、金額' + yen(s.amount) + '、加重額' + yen(s.weighted_amount) : '')).join('。')} />
      {current && <ChartPickNote label={stageLabel(current.stage)} onClear={() => setPicked(null)}>確率 {current.probability}%・{current.count}件{yen(current.amount) !== '—' ? '・金額 ' + yen(current.amount) : ''}・加重額 {yen(current.weighted_amount)}</ChartPickNote>}
    </div>
  );
}

function MonthOutlookChart({ rows, showAmount }: { rows: ForecastData['byMonth']; showAmount: boolean }) {
  const [picked, setPicked] = useState<string | null>(null);
  const option = useMemo(() => {
    const labels = rows.map((m) => periodLabel(m.period));
    const series = showAmount ? [
      { name: '見込み金額', type: 'bar', data: rows.map((m) => m.amount ?? 0), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0] } },
      { name: '加重予測額', type: 'bar', data: rows.map((m) => m.weighted_amount ?? 0), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0] } },
    ] : [{ name: '件数', type: 'bar', data: rows.map((m) => m.count), barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0], color: '#4d98fe' }, label: { show: true, position: 'top', color: CHART_TEXT, fontSize: 11 } }];
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: showAmount ? (v: unknown) => money(Number(v)) : (v: unknown) => String(v) + '件' },
      legend: showAmount ? chartLegend() : undefined, grid: { left: 4, right: 10, top: 20, bottom: showAmount ? 28 : 8, containLabel: true },
      xAxis: categoryAxis(labels), yAxis: showAmount ? valueAxis({ axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => compactYen(v) } }) : valueAxis({ minInterval: 1 }),
      series,
    };
  }, [rows, showAmount]);
  const current = picked ? rows.find((m) => periodLabel(m.period) === picked) : null;
  return (
    <div>
      <EChart option={option} className="h-[250px] w-full" ariaLabel="月別の見通しを示す棒グラフ。完了予定月ごとの金額と加重予測額（金額が非表示の場合は件数）を表示します。" onSelect={(p) => { if (p.name && rows.some((m) => periodLabel(m.period) === p.name)) setPicked(p.name); }} fallbackText={rows.map((m) => periodLabel(m.period) + '：' + m.count + '件' + (showAmount ? '、金額' + yen(m.amount) + '、加重額' + yen(m.weighted_amount) : '')).join('。')} />
      {current && <ChartPickNote label={periodLabel(current.period)} onClear={() => setPicked(null)}>{current.count}件{yen(current.amount) !== '—' ? '・金額 ' + yen(current.amount) : ''}・加重額 {yen(current.weighted_amount)}</ChartPickNote>}
    </div>
  );
}

function OwnerOutlookChart({ rows, showAmount }: { rows: ForecastData['byOwner']; showAmount: boolean }) {
  const [picked, setPicked] = useState<string | null>(null);
  const option = useMemo(() => {
    const names = rows.map((o) => o.owner_name);
    const series = showAmount ? [
      { name: '見込み金額', type: 'bar', data: rows.map((o) => o.amount ?? 0), barMaxWidth: 18, itemStyle: { borderRadius: [0, 3, 3, 0] } },
      { name: '加重予測額', type: 'bar', data: rows.map((o) => o.weighted_amount ?? 0), barMaxWidth: 18, itemStyle: { borderRadius: [0, 3, 3, 0] } },
    ] : [{ name: '件数', type: 'bar', data: rows.map((o) => o.count), barMaxWidth: 22, itemStyle: { borderRadius: [0, 3, 3, 0], color: '#4d98fe' }, label: { show: true, position: 'right', color: CHART_TEXT, fontSize: 11, formatter: (p: any) => String(p.value) + '件' } }];
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: showAmount ? (v: unknown) => money(Number(v)) : (v: unknown) => String(v) + '件' },
      legend: showAmount ? chartLegend() : undefined, grid: { left: 4, right: showAmount ? 28 : 44, top: 12, bottom: showAmount ? 28 : 8, containLabel: true },
      xAxis: showAmount ? valueAxis({ axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => compactYen(v) } }) : valueAxis({ minInterval: 1 }),
      yAxis: categoryAxis(names, { inverse: true }),
      series,
    };
  }, [rows, showAmount]);
  const current = picked ? rows.find((o) => o.owner_name === picked) : null;
  return (
    <div>
      <EChart option={option} className="h-[280px] w-full" ariaLabel="担当者別の見通しを示す横棒グラフ。担当者ごとの金額と加重予測額（金額が非表示の場合は件数）を表示します。" onSelect={(p) => { if (p.name && rows.some((o) => o.owner_name === p.name)) setPicked(p.name); }} fallbackText={rows.map((o) => o.owner_name + '：' + o.count + '件' + (showAmount ? '、金額' + yen(o.amount) + '、加重額' + yen(o.weighted_amount) : '')).join('。')} />
      {current && <ChartPickNote label={current.owner_name} onClear={() => setPicked(null)}>{current.count}件{yen(current.amount) !== '—' ? '・金額 ' + yen(current.amount) : ''}・加重額 {yen(current.weighted_amount)}</ChartPickNote>}
    </div>
  );
}
