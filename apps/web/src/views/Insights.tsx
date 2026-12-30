import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, LayoutGrid, RotateCcw, X } from 'lucide-react';
import type { ViewProps } from '@/App';
import { api, useData } from '@/lib/api';
import { CHART_COLORS, CHART_TEXT, baseChartOption, categoryAxis, chartLegend, compactYen, valueAxis } from '@/lib/chart-theme';
import { useDashboardLayout, type WidgetLayout } from '@/lib/dashboard-layout';
import { day, money, stageLabel, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, Empty, Loading, Stale, cardClass, inputClass, table } from '@/ui/kit';
import { DashboardGrid, type DashboardWidget } from '@/ui/DashboardGrid';
import { EChart, type ChartSelectParams } from '@/ui/EChart';
import { StandardReportsPanel } from './StandardReportsPanel';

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
type PriorityReason = { code: string; label: string; points: number };
type PriorityItem = { rank: number; id: string; name: string; account_name: string; owner_id: string; owner_name: string; stage: string; amount?: number; close_date: string; next_step: string | null; next_step_due_date: string | null; last_contact_at: string | null; quiet_days: number; is_stalled: boolean; is_overdue: boolean; is_next_step_overdue: boolean; score: number; reasons: PriorityReason[]; baseline_rank: number | null };
type PriorityReview = { enabled: false } | { enabled: true; method: string; uses_llm: false; evaluation_status: string; generated_at: string; rules: PriorityReason[]; items: PriorityItem[]; summary: { visible_open_count: number; returned_count: number; baseline_source: string; baseline_top_ids: string[]; baseline_top5_overlap: number; same_top_order_as_baseline: boolean } };
type SnapshotSummary = { id: string; label: string; captured_at: string; weighted_amount?: number };
type Bridge = { from: { id: string; label: string; captured_at: string; weighted_amount: number; row_count: number }; to: { kind: 'snapshot' | 'current'; id?: string; label?: string; captured_at?: string; weighted_amount: number; row_count: number }; delta: number; reconciled: boolean; unchanged_count: number; categories: { key: string; label: string; count: number; delta: number }[]; won_count: number; won_amount?: number };
const KIND_LABEL: Record<string, string> = { call: '電話', meeting: '面談', email: 'メール', note: 'メモ', stage: 'ステージ', amount: '金額', close_date: '完了予定日', owner: '担当者', created: '作成', next_step: '次の一手', task: 'タスク', quote: '見積', document: '議事録', ai_draft: 'AI下書き確定', contact: '主な担当者', lost_reason: '失注理由', management_note: '上長メモ', custom: 'カスタム項目' };

// Widget registry: IDs are persisted in rock.dashboard_layout, so keep them stable and mirrored in the server allowlist.
const DEFAULT_INSIGHTS_LAYOUT: WidgetLayout[] = [
  { id: 'weekly-review', x: 0, y: 0, w: 12, h: 6 },
  { id: 'stage-aging', x: 0, y: 6, w: 6, h: 5 },
  { id: 'forecast-bridge', x: 6, y: 6, w: 6, h: 5 },
  { id: 'loss-reasons', x: 0, y: 11, w: 6, h: 5 },
  { id: 'activity-volume', x: 6, y: 11, w: 6, h: 5 },
  { id: 'owner-pipeline', x: 0, y: 16, w: 12, h: 5 },
];

/** Reports, weekly deal review, and forecast bridge. All endpoints enforce visibility and AccessKit field projection server-side. */
export function Insights({ me, rev, open, say }: ViewProps) {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'standard'>('dashboard');
  const [standardVisited, setStandardVisited] = useState(false);
  const dashboardTabId = useId();
  const standardTabId = useId();
  const dashboardTabRef = useRef<HTMLButtonElement>(null);
  const standardTabRef = useRef<HTMLButtonElement>(null);
  const selectTab = (tab: 'dashboard' | 'standard') => {
    setActiveTab(tab);
    if (tab === 'standard') setStandardVisited(true);
  };
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const order: ReadonlyArray<'dashboard' | 'standard'> = ['dashboard', 'standard'];
    const idx = order.indexOf(activeTab);
    let next: 'dashboard' | 'standard' | null = null;
    if (e.key === 'ArrowRight') next = order[(idx + 1) % order.length];
    else if (e.key === 'ArrowLeft') next = order[(idx - 1 + order.length) % order.length];
    else if (e.key === 'Home') next = order[0];
    else if (e.key === 'End') next = order[order.length - 1];
    if (!next) return;
    e.preventDefault();
    selectTab(next);
    (next === 'dashboard' ? dashboardTabRef.current : standardTabRef.current)?.focus();
  };

  const { data: report, error: reportError, reload: reloadReport } = useData<Reports>('/reports');
  const { data: review, error: reviewError, reload: reloadReview } = useData<Review>('/review');
  const { data: priority, error: priorityError, reload: reloadPriority } = useData<PriorityReview>('/priority-review');
  const { savedLayout, loaded, error: layoutError, clearError, save } = useDashboardLayout('insights', DEFAULT_INSIGHTS_LAYOUT);
  const [editing, setEditing] = useState(false);
  const [draftLayout, setDraftLayout] = useState<WidgetLayout[]>(() => DEFAULT_INSIGHTS_LAYOUT.map((x) => ({ ...x })));
  const [renderLayout, setRenderLayout] = useState<WidgetLayout[]>(() => DEFAULT_INSIGHTS_LAYOUT.map((x) => ({ ...x })));
  const [gridKey, setGridKey] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (rev) { reloadReport(); reloadReview(); reloadPriority(); } }, [rev, reloadReport, reloadReview, reloadPriority]);

  const startEdit = () => { clearError(); setDraftLayout(savedLayout.map((x) => ({ ...x }))); setRenderLayout(savedLayout.map((x) => ({ ...x }))); setEditing(true); };
  const cancelEdit = () => { clearError(); setEditing(false); setRenderLayout(savedLayout.map((x) => ({ ...x }))); setGridKey((k) => k + 1); };
  const resetDefault = () => { clearError(); const d = DEFAULT_INSIGHTS_LAYOUT.map((x) => ({ ...x })); setDraftLayout(d); setRenderLayout(d); setGridKey((k) => k + 1); };
  const commitEdit = async () => {
    setSaving(true);
    try { const normalized = await save(draftLayout); setDraftLayout(normalized); setEditing(false); } catch { /* layoutError is shown below */ }
    finally { setSaving(false); }
  };

  if (!loaded) return <Loading error={layoutError || undefined} />;
  const widgets: DashboardWidget[] = [
    { id: 'weekly-review', title: '週次の案件レビュー', note: '停滞・次の一手の期限切れ・完了予定日超過・直近の変化をまとめて確認します', minW: 8, minH: 4, body: <WeeklyReviewWidget review={review} error={reviewError} priority={priority} priorityError={priorityError} open={open} /> },
    { id: 'stage-aging', title: 'ステージ別の滞留', note: '進行中商談の件数・顧客接点なし・次の一手超過。棒をクリックすると内訳を表示', minW: 4, minH: 3, body: <StageAgingWidget data={report?.stageAging} error={report ? undefined : reportError} loading={!report} /> },
    { id: 'forecast-bridge', title: '予測ブリッジ（スナップショット → 現在）', note: '前回の予測から加重額がどう変わったかを要因別に分解', minW: 4, minH: 4, body: <BridgeWidget /> },
    { id: 'loss-reasons', title: '失注理由', note: '対象期間に失注した商談の理由別内訳。棒をクリックすると詳細を表示', minW: 4, minH: 3, body: <LossReasonsWidget data={report?.lossReasons} error={report ? undefined : reportError} loading={!report} /> },
    { id: 'activity-volume', title: '活動量（記録された履歴）', note: '対象期間に商談へ記録された電話・面談・メール等の件数', minW: 4, minH: 3, body: <ActivityWidget data={report?.activity} error={report ? undefined : reportError} loading={!report} /> },
    { id: 'owner-pipeline', title: '担当者別の進行中パイプライン', note: '自分に見える担当者の合計。棒をクリックすると担当者の内訳を表示', minW: 4, minH: 3, body: <OwnerPipelineWidget data={report?.byOwner} error={report ? undefined : reportError} loading={!report} /> },
  ];
  const layoutForGrid = editing ? renderLayout : savedLayout;

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="分析表示の切り替え" className="flex overflow-x-auto border-b border-fu-line">
        <button
          ref={dashboardTabRef}
          id={dashboardTabId}
          type="button"
          role="tab"
          aria-selected={activeTab === 'dashboard'}
          tabIndex={activeTab === 'dashboard' ? 0 : -1}
          onClick={() => selectTab('dashboard')}
          onKeyDown={onTabKeyDown}
          className={cn(
            'relative shrink-0 px-4 py-2.5 text-[13px] font-medium whitespace-nowrap focus-visible:-outline-offset-2',
            activeTab === 'dashboard'
              ? 'text-fu-accent-text after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-fu-accent'
              : 'text-fu-muted hover:text-fu-ink',
          )}
        >
          週次レビュー・分析ダッシュボード
        </button>
        <button
          ref={standardTabRef}
          id={standardTabId}
          type="button"
          role="tab"
          aria-selected={activeTab === 'standard'}
          tabIndex={activeTab === 'standard' ? 0 : -1}
          onClick={() => selectTab('standard')}
          onKeyDown={onTabKeyDown}
          className={cn(
            'relative shrink-0 px-4 py-2.5 text-[13px] font-medium whitespace-nowrap focus-visible:-outline-offset-2',
            activeTab === 'standard'
              ? 'text-fu-accent-text after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-fu-accent'
              : 'text-fu-muted hover:text-fu-ink',
          )}
        >
          定型レポート
        </button>
      </div>
      <div role="tabpanel" aria-labelledby={dashboardTabId} hidden={activeTab !== 'dashboard'} className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="text-xs leading-5 text-fu-muted">{report ? `集計期間 ${report.range.from} 〜 ${report.range.to}（${report.range.days}日間）。見える範囲の商談だけを集計しています。` : '分析データを読み込んでいます…'}</p>
          <div className="flex flex-wrap items-center gap-2 max-md:hidden">
            {!editing ? (
              <Button size="sm" variant="outline" onClick={startEdit}><LayoutGrid />レイアウト編集</Button>
            ) : (
              <>
                <Button size="sm" variant="outline" disabled={saving} onClick={resetDefault}><RotateCcw />既定に戻す</Button>
                <Button size="sm" variant="outline" disabled={saving} onClick={cancelEdit}><X />キャンセル</Button>
                <Button size="sm" variant="primary" disabled={saving} onClick={() => void commitEdit()}><Check />{saving ? '保存中…' : '保存'}</Button>
              </>
            )}
          </div>
        </div>
        {editing && <p role="status" className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-body max-md:hidden">編集モード：各ウィジェット上部のハンドルをドラッグして移動、端をドラッグしてサイズを変更できます。上下の矢印ボタンでも移動できます。「保存」でこの配置をあなた専用に保存し、「キャンセル」で変更を破棄します。</p>}
        {layoutError && <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">レイアウトを読み込み・保存できませんでした：{layoutError}</p>}
        <Stale error={reportError} />
        {report ? <ReportStats report={report} /> : <div className={cn(cardClass, 'p-4')}><Loading error={reportError} /></div>}
        <DashboardGrid key={gridKey} layout={layoutForGrid} widgets={widgets} editing={editing} onLayoutChange={setDraftLayout} />
      </div>
      <div role="tabpanel" aria-labelledby={standardTabId} hidden={activeTab !== 'standard'}>
        {standardVisited ? <StandardReportsPanel me={me} rev={rev} say={say} /> : null}
      </div>
    </div>
  );
}

function ReportStats({ report }: { report: Reports }) {
  const c = report.conversion;
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <Stat label="受注率" value={c.win_rate_pct === null ? '—' : c.win_rate_pct + '%'} sub={c.won_count + c.lost_count ? '受注 ' + c.won_count + ' / 失注 ' + c.lost_count : '対象期間のクローズなし'} />
      <Stat label="受注金額" value={typeof c.won_amount === 'number' ? money(c.won_amount) : '—'} sub={'平均 ' + (c.avg_won_amount === null ? '—' : money(c.avg_won_amount))} />
      <Stat label="失注金額" value={typeof c.lost_amount === 'number' ? money(c.lost_amount) : '—'} sub={'失注 ' + c.lost_count + '件'} />
      <Stat label="平均営業期間" value={c.avg_cycle_days === null ? '—' : c.avg_cycle_days + '日'} sub="受注案件の作成〜現在ステージ" />
    </dl>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className={cn(cardClass, 'p-4')}><dt className="text-[13px] font-medium text-fu-body">{label}</dt><dd className="mt-2 text-[20px] leading-7 font-medium whitespace-nowrap tabular-nums">{value}</dd><p className="mt-1 text-xs text-fu-muted">{sub}</p></div>;
}

function WeeklyReviewWidget({ review, error, priority, priorityError, open }: { review?: Review; error?: string; priority?: PriorityReview; priorityError?: string; open: (id: string) => void }) {
  return (
    <>
      <Stale error={error} />
      {priorityError && !priority && <p role="alert" className="mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">優先商談ルールを読み込めませんでした：{priorityError}</p>}
      {priority?.enabled && (
        <section aria-label="今日の優先商談（ルール版）" className="mb-4 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-medium">今日の優先商談（ルール版・試作）</h4>
            <Badge tone="plain">LLM不使用・ルール版試作</Badge>
          </div>
          <p className="mt-1 text-[11px] leading-5 text-fu-muted">停滞・次の一手期限切れ・完了予定日超過・次の一手未設定を固定点で並べた決定ルールです。外部AIへの送信や書き込みは行いません。</p>
          {priority.items.length === 0 ? <p className="mt-2 text-xs text-fu-muted">対象の進行中商談はありません。</p> : (
            <ol className="mt-2 space-y-2">
              {priority.items.map((d) => (
                <li key={d.id} className="rounded-fu-md border border-fu-line bg-fu-surface px-3 py-2">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                    <div className="min-w-0">
                      <button type="button" onClick={() => open(d.id)} className="text-left text-sm font-medium text-fu-ink underline decoration-fu-line-strong underline-offset-2 hover:decoration-fu-ink">{d.rank}. {d.name}</button>
                      <p className="mt-0.5 text-xs text-fu-muted">{d.account_name}・<Avatar id={d.owner_id} name={d.owner_name} />{d.owner_name}・{stageLabel(d.stage)}{typeof d.amount === 'number' ? '・' + money(d.amount) : ''}・顧客接点 {d.last_contact_at ? d.quiet_days + '日前' : '記録なし'}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-xs"><span className="font-medium tabular-nums">{d.score}点</span><span className="text-fu-muted">既存レビュー {d.baseline_rank === null ? '対象外（100件超）' : d.baseline_rank + '位'}</span></div>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {d.reasons.length === 0 ? <Badge tone="plain">該当ルールなし</Badge> : d.reasons.map((r) => <Badge key={r.code} tone={r.code === 'stalled' ? 'red' : r.code === 'next_step_overdue' || r.code === 'close_date_overdue' ? 'yellow' : 'blue'}>{r.label} +{r.points}</Badge>)}
                  </div>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-2 text-[11px] leading-5 text-fu-muted">既存レビューTop5との一致 {priority.summary.baseline_top5_overlap}/{priority.items.length}件（順序一致: {priority.summary.same_top_order_as_baseline ? 'はい' : 'いいえ'}）・表示は見える範囲の進行中商談のみ・最大5件。</p>
        </section>
      )}
      {!review ? <Loading error={error} /> : (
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
    </>
  );
}

function ChartState({ loading, error, empty, emptyText }: { loading?: boolean; error?: string; empty: boolean; emptyText: string }) {
  if (loading) return <Loading error={error} />;
  if (error) return <Stale error={error} />;
  if (empty) return <Empty>{emptyText}</Empty>;
  return null;
}

function SelectionNote({ label, children, onClear }: { label: string; children: React.ReactNode; onClear: () => void }) {
  return (
    <div className="mt-2 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fu-body" role="status" aria-live="polite">
      <span className="font-medium">{label}</span><span className="text-fu-muted">{children}</span>
      <button type="button" onClick={onClear} className="text-fu-muted underline underline-offset-2 hover:text-fu-ink">選択を解除</button>
    </div>
  );
}

function StageAgingWidget({ data, loading, error }: { data?: Reports['stageAging']; loading: boolean; error?: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const option = useMemo(() => {
    const rows = data ?? []; if (!rows.length) return null;
    const labels = rows.map((s) => stageLabel(s.stage));
    return {
      ...baseChartOption(),
      tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: chartLegend(), grid: { left: 4, right: 10, top: 16, bottom: 30, containLabel: true },
      xAxis: categoryAxis(labels), yAxis: valueAxis({ minInterval: 1 }),
      series: [
        { name: '進行中', type: 'bar', data: rows.map((s) => s.count), barMaxWidth: 22, itemStyle: { color: CHART_COLORS[1], borderRadius: [3, 3, 0, 0] } },
        { name: '顧客接点なし', type: 'bar', data: rows.map((s) => s.stalled_count), barMaxWidth: 22, itemStyle: { color: CHART_COLORS[0], borderRadius: [3, 3, 0, 0] } },
        { name: '次の一手超過', type: 'bar', data: rows.map((s) => s.next_step_overdue_count), barMaxWidth: 22, itemStyle: { color: '#d99a06', borderRadius: [3, 3, 0, 0] } },
      ],
    };
  }, [data]);
  const rows = data ?? []; const current = selected ? rows.find((s) => s.stage === selected) : null;
  const onSelect = (p: ChartSelectParams) => { const hit = rows.find((s) => stageLabel(s.stage) === p.name); if (hit) setSelected(hit.stage); };
  return (
    <>
      <ChartState loading={loading} error={error} empty={!rows.length} emptyText="進行中の商談はありません。" />
      {rows.length > 0 && option && (
        <div className="flex flex-col">
          <div className="h-[210px] shrink-0"><EChart option={option} className="h-full" ariaLabel="ステージ別滞留の棒グラフ。進行中件数、顧客接点なし、次の一手期限超過の件数を比較できます。" onSelect={onSelect} fallbackText={rows.map((s) => stageLabel(s.stage) + '：進行中' + s.count + '件、停滞' + s.stalled_count + '件').join('。')} /></div>
          {current && <SelectionNote label={stageLabel(current.stage)} onClear={() => setSelected(null)}>進行中 {current.count}件・顧客接点なし 平均{current.avg_quiet_days}日（最大{current.max_quiet_days}日）・停滞 {current.stalled_count}件・次の一手超過 {current.next_step_overdue_count}件</SelectionNote>}
          <details className="mt-2 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary><div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[420px]')}><thead><tr className={table.head}><th className={table.th}>ステージ</th><th className={cn(table.th, 'text-right')}>件数</th><th className={cn(table.th, 'text-right')}>平均顧客接点なし</th><th className={cn(table.th, 'text-right')}>停滞</th><th className={cn(table.th, 'text-right')}>次の一手超過</th></tr></thead><tbody>{rows.map((s) => <tr key={s.stage} className={table.row}><td className={table.td}>{stageLabel(s.stage)}</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.avg_quiet_days}日</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.stalled_count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{s.next_step_overdue_count}件</td></tr>)}</tbody></table></div></details>
        </div>
      )}
    </>
  );
}

function LossReasonsWidget({ data, loading, error }: { data?: Reports['lossReasons']; loading: boolean; error?: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const option = useMemo(() => {
    const rows = data ?? []; if (!rows.length) return null;
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 4, right: 36, top: 8, bottom: 8, containLabel: true },
      xAxis: valueAxis({ minInterval: 1 }), yAxis: categoryAxis(rows.map((r) => r.reason), { inverse: true }),
      series: [{ name: '失注件数', type: 'bar', data: rows.map((r) => r.count), barMaxWidth: 24, itemStyle: { color: CHART_COLORS[1], borderRadius: [0, 3, 3, 0] }, label: { show: true, position: 'right', color: CHART_TEXT, fontSize: 11 } }],
    };
  }, [data]);
  const rows = data ?? []; const current = selected ? rows.find((r) => r.reason === selected) : null;
  return (
    <>
      <ChartState loading={loading} error={error} empty={!rows.length} emptyText="対象期間に失注した商談はありません。" />
      {rows.length > 0 && option && (
        <div className="flex flex-col">
          <div className="h-[210px] shrink-0"><EChart option={option} className="h-full" ariaLabel="失注理由別の件数を示す横棒グラフ。棒をクリックすると理由の詳細を表示します。" onSelect={(p) => { if (p.name && rows.some((r) => r.reason === p.name)) setSelected(p.name); }} fallbackText={rows.map((r) => r.reason + '：' + r.count + '件').join('。')} /></div>
          {current && <SelectionNote label={current.reason} onClear={() => setSelected(null)}>{current.count}件{typeof current.amount === 'number' ? '・失注金額 ' + money(current.amount) : ''}</SelectionNote>}
          <details className="mt-2 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary><div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[360px]')}><thead><tr className={table.head}><th className={table.th}>要因</th><th className={cn(table.th, 'text-right')}>件数</th><th className={cn(table.th, 'text-right')}>失注金額</th></tr></thead><tbody>{rows.map((r) => <tr key={r.reason} className={table.row}><td className={table.td}>{r.reason}</td><td className={cn(table.td, 'text-right tabular-nums')}>{r.count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{typeof r.amount === 'number' ? money(r.amount) : '—'}</td></tr>)}</tbody></table></div></details>
        </div>
      )}
    </>
  );
}

function ActivityWidget({ data, loading, error }: { data?: Reports['activity']; loading: boolean; error?: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const option = useMemo(() => {
    const rows = data ?? []; if (!rows.length) return null;
    const labels = rows.map((a) => KIND_LABEL[a.kind] ?? a.kind);
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 4, right: 10, top: 16, bottom: 8, containLabel: true },
      xAxis: categoryAxis(labels), yAxis: valueAxis({ minInterval: 1 }),
      series: [{ name: '記録件数', type: 'bar', data: rows.map((a) => a.count), barMaxWidth: 34, itemStyle: { color: CHART_COLORS[2], borderRadius: [4, 4, 0, 0] }, label: { show: true, position: 'top', color: CHART_TEXT, fontSize: 11 } }],
    };
  }, [data]);
  const rows = data ?? []; const current = selected ? rows.find((a) => (KIND_LABEL[a.kind] ?? a.kind) === selected) : null;
  return (
    <>
      <ChartState loading={loading} error={error} empty={!rows.length} emptyText="対象期間の履歴はありません。" />
      {rows.length > 0 && option && (
        <div className="flex flex-col">
          <div className="h-[210px] shrink-0"><EChart option={option} className="h-full" ariaLabel="活動量の棒グラフ。電話・面談・メールなど記録種別ごとの件数を示します。" onSelect={(p) => { if (p.name && rows.some((a) => (KIND_LABEL[a.kind] ?? a.kind) === p.name)) setSelected(p.name); }} fallbackText={rows.map((a) => (KIND_LABEL[a.kind] ?? a.kind) + '：' + a.count + '件').join('。')} /></div>
          {current && <SelectionNote label={KIND_LABEL[current.kind] ?? current.kind} onClear={() => setSelected(null)}>記録 {current.count}件</SelectionNote>}
          <details className="mt-2 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary><div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[280px]')}><thead><tr className={table.head}><th className={table.th}>種別</th><th className={cn(table.th, 'text-right')}>件数</th></tr></thead><tbody>{rows.map((a) => <tr key={a.kind} className={table.row}><td className={table.td}>{KIND_LABEL[a.kind] ?? a.kind}</td><td className={cn(table.td, 'text-right tabular-nums')}>{a.count}件</td></tr>)}</tbody></table></div></details>
        </div>
      )}
    </>
  );
}

function OwnerPipelineWidget({ data, loading, error }: { data?: Reports['byOwner']; loading: boolean; error?: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const rows = data ?? [];
  const hasAmount = rows.some((o) => typeof o.open_amount === 'number');
  const option = useMemo(() => {
    if (!rows.length) return null;
    const names = rows.map((o) => o.owner_name);
    const values = rows.map((o) => hasAmount ? (o.open_amount ?? 0) : o.open_count);
    return {
      ...baseChartOption(), tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 4, right: 24, top: 8, bottom: 8, containLabel: true },
      xAxis: valueAxis({ axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => hasAmount ? compactYen(v) : String(v) + '件' } }),
      yAxis: categoryAxis(names, { inverse: true }),
      series: [{ name: hasAmount ? '進行中金額' : '進行中件数', type: 'bar', data: values, barMaxWidth: 24, itemStyle: { color: CHART_COLORS[1], borderRadius: [0, 3, 3, 0] }, label: { show: true, position: 'right', color: CHART_TEXT, fontSize: 11, formatter: (p: any) => hasAmount ? compactYen(Number(p.value)) : String(p.value) + '件' } }],
    };
  }, [rows, hasAmount]);
  const current = selected ? rows.find((o) => o.owner_name === selected) : null;
  return (
    <>
      <ChartState loading={loading} error={error} empty={!rows.length} emptyText="進行中の商談はありません。" />
      {rows.length > 0 && option && (
        <div className="flex flex-col">
          <div className="h-[210px] shrink-0"><EChart option={option} className="h-full" ariaLabel="担当者別の進行中パイプラインを示す横棒グラフ。棒をクリックすると担当者の内訳を表示します。" onSelect={(p) => { if (p.name && rows.some((o) => o.owner_name === p.name)) setSelected(p.name); }} fallbackText={rows.map((o) => o.owner_name + '：' + o.open_count + '件' + (typeof o.open_amount === 'number' ? '、' + money(o.open_amount) : '')).join('。')} /></div>
          {current && <SelectionNote label={current.owner_name} onClear={() => setSelected(null)}>進行中 {current.open_count}件{typeof current.open_amount === 'number' ? '・金額 ' + money(current.open_amount) : ''}・停滞 {current.stalled_count}件・次の一手超過 {current.next_step_overdue_count}件</SelectionNote>}
          <details className="mt-2 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary><div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[420px]')}><thead><tr className={table.head}><th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>件数</th>{hasAmount && <th className={cn(table.th, 'text-right')}>金額</th>}<th className={cn(table.th, 'text-right')}>停滞</th><th className={cn(table.th, 'text-right')}>次の一手超過</th></tr></thead><tbody>{rows.map((o) => <tr key={o.owner_id} className={table.row}><td className={cn(table.td, 'font-medium')}>{o.owner_name}</td><td className={cn(table.td, 'text-right tabular-nums')}>{o.open_count}件</td>{hasAmount && <td className={cn(table.td, 'text-right tabular-nums')}>{typeof o.open_amount === 'number' ? money(o.open_amount) : '—'}</td>}<td className={cn(table.td, 'text-right tabular-nums')}>{o.stalled_count}件</td><td className={cn(table.td, 'text-right tabular-nums')}>{o.next_step_overdue_count}件</td></tr>)}</tbody></table></div></details>
        </div>
      )}
    </>
  );
}

function BridgeWidget() {
  const { data: snapshots, error } = useData<SnapshotSummary[]>('/forecast/snapshots');
  const [fromId, setFromId] = useState('');
  const [bridge, setBridge] = useState<Bridge | null>(null);
  const [bridgeError, setBridgeError] = useState('');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  useEffect(() => {
    if (!fromId) { setBridge(null); setBridgeError(''); return; }
    setBridgeError(''); setSelectedIndex(null);
    api<Bridge>('GET', '/forecast/bridge?from=' + encodeURIComponent(fromId)).then(setBridge, (e: Error) => { setBridge(null); setBridgeError(e.message); });
  }, [fromId]);
  useEffect(() => { if (snapshots?.length && !snapshots.some((s) => s.id === fromId)) setFromId(snapshots[0].id); }, [snapshots]);
  const option = useMemo(() => {
    if (!bridge) return null;
    const cats = ['起点', ...bridge.categories.map((c) => c.label), '現在'];
    const base: number[] = []; const bars: { value: number; itemStyle: { color: string } }[] = [];
    base.push(0); bars.push({ value: bridge.from.weighted_amount, itemStyle: { color: CHART_COLORS[1] } });
    let prev = bridge.from.weighted_amount;
    for (const c of bridge.categories) {
      const d = c.delta;
      if (d >= 0) { base.push(prev); bars.push({ value: d, itemStyle: { color: CHART_COLORS[2] } }); }
      else { base.push(prev + d); bars.push({ value: -d, itemStyle: { color: CHART_COLORS[0] } }); }
      prev += d;
    }
    base.push(0); bars.push({ value: bridge.to.weighted_amount, itemStyle: { color: CHART_COLORS[4] } });
    return {
      ...baseChartOption(),
      tooltip: {
        ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' },
        formatter: (params: any) => {
          const list = Array.isArray(params) ? params : [params]; const i = Number(list[0]?.dataIndex ?? 0); const isEdge = i === 0 || i === cats.length - 1;
          const val = isEdge ? (i === 0 ? bridge.from.weighted_amount : bridge.to.weighted_amount) : bridge.categories[i - 1].delta;
          const lines = [cats[i], (isEdge ? '加重予測額：' : '増減：') + (val > 0 && !isEdge ? '+' : '') + money(val)];
          if (!isEdge) lines.push('件数：' + bridge.categories[i - 1].count + '件');
          return lines.join('\n');
        },
      },
      grid: { left: 4, right: 10, top: 24, bottom: 10, containLabel: true },
      xAxis: categoryAxis(cats, { axisLabel: { color: CHART_TEXT, fontSize: 10, interval: 0, rotate: bridge.categories.length > 4 ? 22 : 0 } }),
      yAxis: valueAxis({ axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => compactYen(v) } }),
      series: [
        { name: '基準', type: 'bar', stack: 'bridge', data: base, itemStyle: { color: 'transparent' }, silent: true, tooltip: { show: false }, emphasis: { disabled: true } },
        { name: '加重予測額', type: 'bar', stack: 'bridge', data: bars, barMaxWidth: 38, itemStyle: { borderRadius: [3, 3, 0, 0] },
          label: { show: true, position: 'top', color: CHART_TEXT, fontSize: 10, formatter: (p: any) => { const i = p.dataIndex; if (i === 0 || i === cats.length - 1) return ''; const d = bridge.categories[i - 1].delta; return d === 0 ? '' : (d > 0 ? '+' : '−') + compactYen(Math.abs(d)); } } },
      ],
    };
  }, [bridge]);
  if (!snapshots) return <><Stale error={error} /><Loading error={error} /></>;
  if (snapshots.length === 0) return <Empty>比較できるスナップショットがありません。予測画面で撮影してください。</Empty>;
  const bridgeSelection = bridge && selectedIndex !== null ? (selectedIndex === 0 ? { label: '起点：' + bridge.from.label, detail: money(bridge.from.weighted_amount) + '（' + bridge.from.row_count + '件）' } : selectedIndex === bridge.categories.length + 1 ? { label: '現在', detail: money(bridge.to.weighted_amount) + '（' + bridge.to.row_count + '件）' } : (() => { const c = bridge.categories[selectedIndex - 1]; return c ? { label: c.label, detail: c.count + '件・' + (c.delta > 0 ? '+' : '') + money(c.delta) } : null; })()) : null;
  return (
    <div className="flex flex-col">
      <label className="shrink-0 text-xs text-fu-muted">比較元 <select aria-label="比較元のスナップショット" value={fromId} onChange={(e) => setFromId(e.target.value)} className={cn(inputClass, 'mt-1 w-auto max-w-full')}>{snapshots.map((s) => <option key={s.id} value={s.id}>{s.label || '（無題）'}・{when(s.captured_at)}</option>)}</select></label>
      {bridgeError && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{bridgeError}</p>}
      {bridge && (
        <>
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 text-sm"><span>{money(bridge.from.weighted_amount)}</span><span className="text-fu-muted">→</span><span className="font-medium">{money(bridge.to.weighted_amount)}</span><span className={cn('font-medium tabular-nums', bridge.delta < 0 ? 'text-fu-negative-text' : 'text-fu-positive-text')}>（差額 {(bridge.delta > 0 ? '+' : '') + money(bridge.delta)}）</span>{bridge.reconciled && <Badge tone="green">要因分解が一致</Badge>}</div>
          {option && <div className="h-[200px] shrink-0"><EChart option={option} className="h-full" ariaLabel="予測ブリッジのウォーターフォール。起点の加重予測額から各要因の増減を経て現在の加重予測額になるまでの内訳を示します。棒をクリックすると要因の詳細を表示します。" onSelect={(p) => { if (typeof p.dataIndex === 'number' && p.dataIndex > 0) setSelectedIndex(p.dataIndex); }} /></div>}
          {bridgeSelection && <SelectionNote label={bridgeSelection.label} onClear={() => setSelectedIndex(null)}>{bridgeSelection.detail}</SelectionNote>}
          <details className="shrink-0 text-xs text-fu-muted"><summary className="cursor-pointer select-none hover:text-fu-ink">表で見る</summary><div className={cn(table.wrap, 'mt-2')}><table className={cn(table.table, 'min-w-[360px]')}><thead><tr className={table.head}><th className={table.th}>要因</th><th className={cn(table.th, 'text-right')}>件数</th><th className={cn(table.th, 'text-right')}>加重額の増減</th></tr></thead><tbody>{bridge.categories.map((c) => <tr key={c.key} className={table.row}><td className={table.td}>{c.label}</td><td className={cn(table.td, 'text-right tabular-nums')}>{c.count}件</td><td className={cn(table.td, 'text-right font-medium tabular-nums', c.delta < 0 ? 'text-fu-negative-text' : c.delta > 0 ? 'text-fu-positive-text' : '')}>{(c.delta > 0 ? '+' : '') + money(c.delta)}</td></tr>)}</tbody></table></div></details>
          <p className="mt-2 shrink-0 text-xs text-fu-muted">受注 {bridge.won_count}件{typeof bridge.won_amount === 'number' ? '（受注金額 ' + money(bridge.won_amount) + '）' : ''}・変化なし {bridge.unchanged_count}件。画面の数値は閲覧者の見える範囲だけを集計しています。</p>
        </>
      )}
    </div>
  );
}
