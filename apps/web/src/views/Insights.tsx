import { useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { api, useData } from '@/lib/api';
import { day, money, stageLabel, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Card, Empty, Loading, Stale, cardClass, inputClass, table } from '@/ui/kit';

type Reports = {
  range: { from: string; to: string; days: number };
  conversion: { won_count: number; won_amount?: number; lost_count: number; lost_amount?: number; win_rate_pct: number | null; avg_won_amount: number | null; avg_cycle_days: number | null };
  lossReasons: { reason: string; count: number; amount?: number }[];
  stageAging: { stage: string; count: number; amount?: number; avg_quiet_days: number; max_quiet_days: number; stalled_count: number; next_step_overdue_count: number }[];
  activity: { kind: string; count: number }[];
  byOwner: { owner_id: string; owner_name: string; open_count: number; open_amount?: number; stalled_count: number; next_step_overdue_count: number }[];
};
type ReviewItem = { id: string; name: string; account_name: string; owner_id: string; owner_name: string; stage: string; amount?: number; close_date: string; next_step: string; next_step_due_date: string | null; last_contact_at: string | null; quiet_days: number; is_stalled: boolean; is_overdue: boolean; is_next_step_overdue: boolean; changes: { id: number; kind: string; body: string; old_value: string | null; new_value: string | null; created_at: string; actor: string }[] };
type Review = { since_date: string; today: string; items: ReviewItem[]; summary: { open_count: number; stalled_count: number; next_step_overdue_count: number; overdue_count: number; with_changes_count: number } };
type SnapshotSummary = { id: string; label: string; captured_at: string; weighted_amount?: number };
type Bridge = { from: { id: string; label: string; captured_at: string; weighted_amount: number; row_count: number }; to: { kind: 'snapshot' | 'current'; id?: string; label?: string; captured_at?: string; weighted_amount: number; row_count: number }; delta: number; reconciled: boolean; unchanged_count: number; categories: { key: string; label: string; count: number; delta: number }[]; won_count: number; won_amount?: number };
const KIND_LABEL: Record<string, string> = { call: '電話', meeting: '面談', email: 'メール', note: 'メモ', stage: 'ステージ', amount: '金額', close_date: '完了予定日', owner: '担当者', created: '作成', next_step: '次の一手', task: 'タスク', quote: '見積', document: '議事録', contact: '主な担当者', lost_reason: '失注理由', management_note: '上長メモ', custom: 'カスタム項目' };

/** Reports, weekly deal review, and forecast bridge. All endpoints enforce visibility and AccessKit field projection server-side. */
export function Insights({ rev, open }: ViewProps) {
  const { data: report, error: reportError, reload: reloadReport } = useData<Reports>('/reports');
  const { data: review, error: reviewError, reload: reloadReview } = useData<Review>('/review');
  useEffect(() => { if (rev) { reloadReport(); reloadReview(); } }, [rev, reloadReport, reloadReview]);
  return (
    <div className="space-y-4">
      <Card title="週次の案件レビュー" note="停滞・次の一手の期限切れ・完了予定日超過・直近の変化をまとめて確認します">
        <Stale error={reviewError} />
        {!review ? <Loading error={reviewError} /> : (
          <>
            <div className="mb-3 flex flex-wrap gap-2 text-xs">
              <Badge tone="plain">進行中 {review.summary.open_count}件</Badge>
              <Badge tone={review.summary.stalled_count ? 'red' : 'plain'}>顧客接点なし {review.summary.stalled_count}件</Badge>
              <Badge tone={review.summary.next_step_overdue_count ? 'yellow' : 'plain'}>次の一手の期限超過 {review.summary.next_step_overdue_count}件</Badge>
              <Badge tone={review.summary.overdue_count ? 'yellow' : 'plain'}>完了予定日超過 {review.summary.overdue_count}件</Badge>
              <Badge tone="blue">{review.since_date} 以降に変化 {review.summary.with_changes_count}件</Badge>
            </div>
            {review.items.length === 0 ? <Empty>進行中の商談はありません。</Empty> : (
              <div className={table.wrap}><table className={cn(table.table, 'min-w-[920px]')}>
                <thead><tr className={table.head}><th className={table.th}>商談</th><th className={table.th}>ステージ</th><th className={cn(table.th, 'text-right')}>金額</th><th className={cn(table.th, 'text-right')}>顧客接点</th><th className={table.th}>次の一手</th><th className={table.th}>直近の変化</th></tr></thead>
                <tbody>{review.items.map((d) => (
                  <tr key={d.id} className={table.row}>
                    <td className={table.td}><button type="button" onClick={() => open(d.id)} className="text-left font-medium text-fu-ink underline decoration-fu-line-strong underline-offset-2 hover:decoration-fu-ink">{d.name}</button><p className="mt-0.5 text-xs text-fu-muted">{d.account_name}・<Avatar id={d.owner_id} name={d.owner_name} />{d.owner_name}</p></td>
                    <td className={table.td}><Badge tone="blue">{stageLabel(d.stage)}</Badge></td>
                    <td className={cn(table.td, 'text-right tabular-nums')}>{typeof d.amount === 'number' ? money(d.amount) : '—'}</td>
                    <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}><span className={d.is_stalled ? 'font-medium text-fu-negative-text' : ''}>{d.last_contact_at ? d.quiet_days + '日前' : '記録なし'}</span></td>
                    <td className={table.td}><p className="max-w-[220px] text-[13px]">{d.next_step || <span className="text-fu-muted">未設定</span>}</p>{d.next_step_due_date && <p className={cn('mt-0.5 text-xs', d.is_next_step_overdue ? 'font-medium text-fu-negative-text' : 'text-fu-muted')}>期限 {day(d.next_step_due_date)}{d.is_next_step_overdue ? '（超過）' : ''}</p>}</td>
                    <td className={table.td}>{d.changes.length === 0 ? <span className="text-xs text-fu-muted">変化なし</span> : <ul className="space-y-0.5 text-xs">{d.changes.slice(0, 3).map((e) => <li key={e.id} className="whitespace-nowrap"><span className="text-fu-muted">{when(e.created_at)} {e.actor}：</span>{e.kind === 'note' || e.kind === 'call' || e.kind === 'meeting' || e.kind === 'email' ? e.body.slice(0, 36) : (KIND_LABEL[e.kind] ?? e.kind) + (e.old_value || e.new_value ? ' ' + (e.old_value ?? '') + '→' + (e.new_value ?? '') : '')}</li>)}</ul>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </>
        )}
      </Card>
      <Stale error={reportError} />
      {!report ? <Loading error={reportError} /> : <ReportPanels report={report} />}
      <BridgePanel />
    </div>
  );
}

function ReportPanels({ report }: { report: Reports }) {
  const c = report.conversion;
  return (
    <>
      <p className="text-xs text-fu-muted">集計期間 {report.range.from} 〜 {report.range.to}（{report.range.days}日間）。見える範囲の商談だけを集計しています。</p>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="受注率" value={c.win_rate_pct === null ? '—' : c.win_rate_pct + '%'} sub={c.won_count + c.lost_count ? '受注 ' + c.won_count + ' / 失注 ' + c.lost_count : '対象期間のクローズなし'} />
        <Stat label="受注金額" value={typeof c.won_amount === 'number' ? money(c.won_amount) : '—'} sub={'平均 ' + (c.avg_won_amount === null ? '—' : money(c.avg_won_amount))} />
        <Stat label="失注金額" value={typeof c.lost_amount === 'number' ? money(c.lost_amount) : '—'} sub={'失注 ' + c.lost_count + '件'} />
        <Stat label="平均営業期間" value={c.avg_cycle_days === null ? '—' : c.avg_cycle_days + '日'} sub="受注案件の作成〜現在ステージ" />
      </dl>
      <div className="mt-4 grid items-start gap-4 xl:grid-cols-2">
        <Card title="ステージ別の滞留" note="進行中商談の件数・顧客接点なしの日数・要注意の内訳">
          {!report.stageAging.length ? <Empty>進行中の商談はありません。</Empty> : <div className={table.wrap}><table className={cn(table.table, 'min-w-[480px]')}><thead><tr className={table.head}><th className={table.th}>ステージ</th><th className={cn(table.th, 'text-right')}>件数</th><th className={cn(table.th, 'text-right')}>平均顧客接点なし</th><th className={cn(table.th, 'text-right')}>停滞</th><th className={cn(table.th, 'text-right')}>次の一手超過</th></tr></thead><tbody>{report.stageAging.map((s) => <tr key={s.stage} className={table.row}><td className={table.td}><Badge tone="blue">{stageLabel(s.stage)}</Badge></td><td className={cn(table.td, 'text-right tabular-nums')}>{s.count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.avg_quiet_days}日</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.stalled_count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.next_step_overdue_count}件</td></tr>)}</tbody></table></div>}
        </Card>
        <Card title="失注理由" note="対象期間に失注した商談の理由別内訳">
          {!report.lossReasons.length ? <Empty>対象期間に失注した商談はありません。</Empty> : <ul className="divide-y divide-fu-line">{report.lossReasons.map((r) => <li key={r.reason} className="flex items-center justify-between gap-3 py-2 text-sm"><span>{r.reason}</span><span className="text-xs text-fu-muted tabular-nums">{r.count}件{typeof r.amount === 'number' ? '・' + money(r.amount) : ''}</span></li>)}</ul>}
        </Card>
        <Card title="活動量（記録された履歴）" note="対象期間に商談へ記録された電話・面談・メール等の件数">
          {!report.activity.length ? <Empty>対象期間の履歴はありません。</Empty> : <div className="flex flex-wrap gap-2">{report.activity.map((a) => <Badge key={a.kind} tone="plain">{KIND_LABEL[a.kind] ?? a.kind} {a.count}件</Badge>)}</div>}
        </Card>
        <Card title="担当者別の進行中パイプライン" note="自分に見える担当者の合計">
          {!report.byOwner.length ? <Empty>進行中の商談はありません。</Empty> : <div className={table.wrap}><table className={cn(table.table, 'min-w-[420px]')}><thead><tr className={table.head}><th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>件数</th>{report.byOwner.some((r) => typeof r.open_amount === 'number') && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>停滞</th></tr></thead><tbody>{report.byOwner.map((o) => <tr key={o.owner_id} className={table.row}><td className={cn(table.td, 'font-medium')}>{o.owner_name}</td><td className={cn(table.td, 'text-right tabular-nums')}>{o.open_count}件</td>{typeof o.open_amount === 'number' && <td className={cn(table.td, 'text-right tabular-nums')}>{money(o.open_amount)}</td>}<td className={cn(table.td, 'text-right tabular-nums')}>{o.stalled_count}件</td></tr>)}</tbody></table></div>}
        </Card>
      </div>
    </>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className={cn(cardClass, 'p-4')}><dt className="text-[13px] font-medium text-fu-body">{label}</dt><dd className="mt-2 text-[20px] leading-7 font-medium whitespace-nowrap tabular-nums">{value}</dd><p className="mt-1 text-xs text-fu-muted">{sub}</p></div>;
}

function BridgePanel() {
  const { data: snapshots, error } = useData<SnapshotSummary[]>('/forecast/snapshots');
  const [fromId, setFromId] = useState('');
  const [bridge, setBridge] = useState<Bridge | null>(null);
  const [bridgeError, setBridgeError] = useState('');
  useEffect(() => {
    if (!fromId) { setBridge(null); setBridgeError(''); return; }
    setBridgeError('');
    api<Bridge>('GET', '/forecast/bridge?from=' + encodeURIComponent(fromId)).then(setBridge, (e: Error) => { setBridge(null); setBridgeError(e.message); });
  }, [fromId]);
  useEffect(() => { if (snapshots?.length && !snapshots.some((s) => s.id === fromId)) setFromId(snapshots[0].id); }, [snapshots]);
  return (
    <Card title="予測ブリッジ（スナップショット → 現在）" note="前回の予測から加重額がどう変わったかを、新規・増加・減少・時期変更・受注・失注に分解します">
      <Stale error={error} />
      {!snapshots ? <Loading error={error} /> : snapshots.length === 0 ? <Empty>比較できるスナップショットがありません。予測画面で撮影してください。</Empty> : (
        <>
          <label className="text-xs text-fu-muted">比較元 <select aria-label="比較元のスナップショット" value={fromId} onChange={(e) => setFromId(e.target.value)} className={cn(inputClass, 'mt-1 w-auto max-w-full')}>{snapshots.map((s) => <option key={s.id} value={s.id}>{s.label || '（無題）'}・{when(s.captured_at)}</option>)}</select></label>
          {bridgeError && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{bridgeError}</p>}
          {bridge && (
            <div className="mt-4">
              <div className="flex flex-wrap items-center gap-3 text-sm"><span>{money(bridge.from.weighted_amount)}</span><span className="text-fu-muted">→</span><span className="font-medium">{money(bridge.to.weighted_amount)}</span><span className={cn('font-medium tabular-nums', bridge.delta < 0 ? 'text-fu-negative-text' : 'text-fu-positive-text')}>（差額 {(bridge.delta > 0 ? '+' : '') + money(bridge.delta)}）</span>{bridge.reconciled && <Badge tone="green">要因分解が一致</Badge>}</div>
              <div className={cn(table.wrap, 'mt-3')}><table className={cn(table.table, 'min-w-[420px]')}><thead><tr className={table.head}><th className={table.th}>要因</th><th className={cn(table.th, 'text-right')}>件数</th><th className={cn(table.th, 'text-right')}>加重額の増減</th></tr></thead><tbody>{bridge.categories.map((c) => <tr key={c.key} className={table.row}><td className={table.td}>{c.label}</td><td className={cn(table.td, 'text-right tabular-nums')}>{c.count}件</td><td className={cn(table.td, 'text-right font-medium tabular-nums', c.delta < 0 ? 'text-fu-negative-text' : c.delta > 0 ? 'text-fu-positive-text' : '')}>{(c.delta > 0 ? '+' : '') + money(c.delta)}</td></tr>)}</tbody></table></div>
              <p className="mt-2 text-xs text-fu-muted">受注 {bridge.won_count}件{typeof bridge.won_amount === 'number' ? '（受注金額 ' + money(bridge.won_amount) + '）' : ''}・変化なし {bridge.unchanged_count}件。画面の数値は閲覧者の見える範囲だけを集計しています。</p>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
