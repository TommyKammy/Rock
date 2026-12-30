import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { BarChart3, Play, Save, Trash2 } from 'lucide-react';
import { type Me, api } from '@/lib/api';
import { CHART_COLORS, CHART_TEXT, baseChartOption, categoryAxis, compactYen, valueAxis } from '@/lib/chart-theme';
import { money, stageLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, cardClass, inputClass, selectClass, table } from '@/ui/kit';
import { EChart } from '@/ui/EChart';

type SemanticCube = 'deals' | 'quotes' | 'quote_lines' | 'tasks' | 'activities';
type SemanticFilter = { member: string; operator: 'equals' | 'in' | 'gte' | 'lte'; values: string[] };
type SemanticQueryPayload = { measures: string[]; dimensions: string[]; filters: SemanticFilter[]; limit?: number };
type SemanticResult = { cube: SemanticCube; measures: string[]; dimensions: string[]; data: Record<string, string | number | null>[] };
type SavedReport = {
  id: string;
  ownerId: string;
  scope: 'personal' | 'team';
  name: string;
  cubeName: SemanticCube;
  query: SemanticQueryPayload;
  chartType: 'bar' | 'line' | 'pie' | 'table' | 'kpi';
};

type Preset = {
  id: string;
  label: string;
  description: string;
  cube: SemanticCube;
  dimension: string;
  measures: string[];
  filterKind?: 'deal_stage' | 'quote_status';
};

const PRESETS: readonly Preset[] = [
  { id: 'deal-by-account', label: '取引先別パイプライン', description: '取引先ごとの商談件数・金額', cube: 'deals', dimension: 'deals.account_name', measures: ['deals.count', 'deals.sum_amount'], filterKind: 'deal_stage' },
  { id: 'deal-by-industry', label: '業種別パイプライン', description: '取引先の業種別件数・金額', cube: 'deals', dimension: 'deals.account_industry', measures: ['deals.count', 'deals.sum_amount'], filterKind: 'deal_stage' },
  { id: 'quote-line-by-product', label: '製品別見積集計', description: '見積明細の製品別数量・金額', cube: 'quote_lines', dimension: 'quote_lines.product_name', measures: ['quote_lines.sum_quantity', 'quote_lines.sum_net_amount'], filterKind: 'quote_status' },
  { id: 'quote-line-by-category', label: '製品カテゴリ別見積集計', description: '製品カテゴリ別数量・金額', cube: 'quote_lines', dimension: 'quote_lines.product_category', measures: ['quote_lines.sum_quantity', 'quote_lines.sum_net_amount'], filterKind: 'quote_status' },
  { id: 'deal-by-stage', label: 'ステージ別パイプライン', description: 'ステージごとの件数・金額', cube: 'deals', dimension: 'deals.stage', measures: ['deals.count', 'deals.sum_amount'], filterKind: 'deal_stage' },
  { id: 'deal-by-owner', label: '担当者別パイプライン', description: '見える範囲の担当者別件数・金額', cube: 'deals', dimension: 'deals.owner_name', measures: ['deals.count', 'deals.sum_amount'], filterKind: 'deal_stage' },
  { id: 'deal-by-close-month', label: '月別完了予定', description: '完了予定月ごとの件数・金額', cube: 'deals', dimension: 'deals.close_month', measures: ['deals.count', 'deals.sum_amount'], filterKind: 'deal_stage' },
  { id: 'quote-by-status', label: '見積ステータス別集計', description: '見積の状態別件数・合計額', cube: 'quotes', dimension: 'quotes.status', measures: ['quotes.count', 'quotes.sum_total'], filterKind: 'quote_status' },
  { id: 'activity-by-kind', label: '活動種別集計', description: '電話・面談・メール等の件数', cube: 'activities', dimension: 'activities.kind', measures: ['activities.count'] },
  { id: 'task-by-status', label: 'タスク状態別集計', description: '未完了・完了タスク件数', cube: 'tasks', dimension: 'tasks.status', measures: ['tasks.count'] },
];

const MEMBER_LABEL: Record<string, string> = {
  'deals.account_name': '取引先',
  'deals.account_industry': '業種',
  'deals.stage': 'ステージ',
  'deals.owner_name': '担当者',
  'deals.close_month': '完了予定月',
  'deals.count': '商談件数',
  'deals.sum_amount': '合計金額',
  'deals.avg_amount': '平均金額',
  'deals.weighted_amount': '加重予測額',
  'quotes.status': '見積ステータス',
  'quotes.account_name': '取引先',
  'quotes.count': '見積件数',
  'quotes.sum_total': '見積合計額',
  'quote_lines.product_name': '製品名',
  'quote_lines.product_code': '製品コード',
  'quote_lines.product_category': '製品カテゴリ',
  'quote_lines.account_name': '取引先',
  'quote_lines.quote_status': '見積ステータス',
  'quote_lines.count': '明細行数',
  'quote_lines.sum_quantity': '数量合計',
  'quote_lines.sum_net_amount': '明細金額合計',
  'activities.kind': '活動種別',
  'activities.count': '活動件数',
  'tasks.status': 'タスク状態',
  'tasks.priority': '優先度',
  'tasks.count': 'タスク件数',
};

const MONETARY_MEASURES = new Set(['deals.sum_amount', 'deals.avg_amount', 'deals.weighted_amount', 'quotes.sum_total', 'quote_lines.sum_net_amount']);
const QUOTE_STATUS_LABEL: Record<string, string> = {
  draft: '下書き',
  pending_approval: '承認待ち',
  approved: '承認済み',
  rejected: '差し戻し',
  confirmed: '確定',
  cancelled: '取消',
};
const TASK_STATUS_LABEL: Record<string, string> = { open: '未完了', done: '完了' };
const ACTIVITY_KIND_LABEL: Record<string, string> = {
  call: '電話',
  meeting: '面談',
  email: 'メール',
  note: 'メモ',
  stage: 'ステージ変更',
  amount: '金額変更',
  close_date: '予定日変更',
  owner: '担当変更',
  created: '作成',
  next_step: '次の一手',
  task: 'タスク',
  quote: '見積',
  document: '議事録',
  ai_draft: 'AI下書き確定',
  contact: '主担当者',
  lost_reason: '失注理由',
  custom: 'カスタム項目',
};

function formatDimValue(dimension: string, raw: string | number | null): string {
  if (raw === null || raw === '') return '未設定';
  const s = String(raw);
  if (dimension === 'deals.stage') return stageLabel(s);
  if (dimension === 'quotes.status' || dimension === 'quote_lines.quote_status') return QUOTE_STATUS_LABEL[s] ?? s;
  if (dimension === 'tasks.status') return TASK_STATUS_LABEL[s] ?? s;
  if (dimension === 'activities.kind') return ACTIVITY_KIND_LABEL[s] ?? s;
  return s;
}

function formatMeasureValue(measure: string, raw: string | number | null): string {
  const n = Number(raw ?? 0);
  if (MONETARY_MEASURES.has(measure)) return money(n);
  if (measure === 'quote_lines.sum_quantity') return n.toLocaleString('ja-JP');
  return `${n.toLocaleString('ja-JP')}件`;
}

export function StandardReportsPanel({ me, rev, say }: { me: Me; rev: number; say: (m: string, bad?: boolean) => void }) {
  const canShareTeam = Boolean(me.isAdmin || me.isManager);
  const resultHeadingId = useId();
  const savedHeadingId = useId();
  const saveFormHeadingId = useId();
  const saveNameId = useId();
  const saveScopeId = useId();
  const filterSelectId = useId();

  const [selectedPresetId, setSelectedPresetId] = useState<string>(PRESETS[0].id);
  const [filterValue, setFilterValue] = useState('');
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [activeTitle, setActiveTitle] = useState<string>(PRESETS[0].label);
  const [activeCube, setActiveCube] = useState<SemanticCube>(PRESETS[0].cube);
  const [activeQuery, setActiveQuery] = useState<SemanticQueryPayload>({
    measures: PRESETS[0].measures,
    dimensions: [PRESETS[0].dimension],
    filters: [],
    limit: 50,
  });
  const [result, setResult] = useState<SemanticResult | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState('');
  const reqSeq = useRef(0);

  const [savedReports, setSavedReports] = useState<SavedReport[] | null>(null);
  const [savedError, setSavedError] = useState('');
  const [saveName, setSaveName] = useState('');
  const [saveScope, setSaveScope] = useState<'personal' | 'team'>('personal');
  const [saving, setSaving] = useState(false);

  const preset = PRESETS.find((p) => p.id === selectedPresetId) ?? PRESETS[0];

  const executeQuery = useCallback(async (cube: SemanticCube, query: SemanticQueryPayload, title: string, savedId: string | null = null) => {
    const seq = ++reqSeq.current;
    setRunning(true);
    setRunError('');
    setResult(null);
    setActiveSavedId(savedId);
    setActiveTitle(title);
    setActiveCube(cube);
    setActiveQuery(query);
    try {
      const data = await api<SemanticResult>('POST', '/reports/semantic/query', { cube, query });
      if (seq !== reqSeq.current) return;
      setResult(data);
    } catch (e) {
      if (seq !== reqSeq.current) return;
      setResult(null);
      setRunError((e as Error).message);
    } finally {
      if (seq === reqSeq.current) setRunning(false);
    }
  }, []);

  const loadSaved = useCallback(async () => {
    try {
      const res = await api<{ items: SavedReport[] }>('GET', '/reports/custom');
      setSavedReports(res.items ?? []);
      setSavedError('');
    } catch (e) {
      setSavedError((e as Error).message);
    }
  }, []);

  const runPreset = useCallback((p: Preset, filterVal: string) => {
    const filters: SemanticFilter[] = [];
    if (filterVal) {
      if (p.filterKind === 'deal_stage') {
        filters.push({ member: 'deals.stage', operator: 'equals', values: [filterVal] });
      } else if (p.filterKind === 'quote_status') {
        filters.push({
          member: p.cube === 'quote_lines' ? 'quote_lines.quote_status' : 'quotes.status',
          operator: 'equals',
          values: [filterVal],
        });
      }
    }
    const query: SemanticQueryPayload = {
      measures: p.measures,
      dimensions: [p.dimension],
      filters,
      limit: 50,
    };
    void executeQuery(p.cube, query, p.label);
  }, [executeQuery]);

  useEffect(() => {
    runPreset(PRESETS[0], '');
    void loadSaved();
  }, [runPreset, loadSaved]);

  useEffect(() => {
    if (!rev) return;
    void loadSaved();
  }, [rev, loadSaved]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = saveName.trim();
    if (!trimmed) return;
    setSaving(true);
    setSavedError('');
    try {
      await api('POST', '/reports/custom', {
        name: trimmed,
        scope: canShareTeam ? saveScope : 'personal',
        cubeName: activeCube,
        query: activeQuery,
        chartType: 'bar',
      });
      setSaveName('');
      await loadSaved();
      say(`レポート「${trimmed}」を保存しました。`);
    } catch (err) {
      setSavedError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const runSaved = async (rep: SavedReport) => {
    const seq = ++reqSeq.current;
    setRunning(true);
    setRunError('');
    setResult(null);
    setActiveSavedId(rep.id);
    setActiveTitle(rep.name);
    setActiveCube(rep.cubeName);
    setActiveQuery(rep.query);
    try {
      const data = await api<SemanticResult>('POST', `/reports/custom/${rep.id}/run`);
      if (seq !== reqSeq.current) return;
      setResult(data);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setResult(null);
      setRunError((err as Error).message);
    } finally {
      if (seq === reqSeq.current) setRunning(false);
    }
  };

  const rerunActive = () => {
    if (activeSavedId) {
      const rep = savedReports?.find((r) => r.id === activeSavedId);
      if (rep) {
        void runSaved(rep);
        return;
      }
    }
    void executeQuery(activeCube, activeQuery, activeTitle, null);
  };

  const deleteSaved = async (rep: SavedReport) => {
    if (!window.confirm(`保存済みレポート「${rep.name}」を削除しますか？`)) return;
    setSavedError('');
    try {
      await api('DELETE', `/reports/custom/${rep.id}`);
      await loadSaved();
      say(`保存済みレポート「${rep.name}」を削除しました。`);
    } catch (err) {
      setSavedError((err as Error).message);
    }
  };

  const primaryDim = result?.dimensions[0] ?? activeQuery.dimensions[0];
  const chartMeasure = result?.measures.find((m) => MONETARY_MEASURES.has(m)) ?? result?.measures[0];

  const chartOption = useMemo(() => {
    if (!result || !result.data.length || !primaryDim || !chartMeasure) return null;
    const isMoney = MONETARY_MEASURES.has(chartMeasure);
    const labels = result.data.map((row) => formatDimValue(primaryDim, row[primaryDim]));
    const values = result.data.map((row) => Number(row[chartMeasure] ?? 0));
    return {
      ...baseChartOption(),
      tooltip: { ...baseChartOption().tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 4, right: 20, top: 18, bottom: 16, containLabel: true },
      xAxis: categoryAxis(labels, { axisLabel: { color: CHART_TEXT, fontSize: 10, interval: 0, rotate: labels.length > 5 ? 24 : 0 } }),
      yAxis: valueAxis({
        minInterval: isMoney ? undefined : 1,
        axisLabel: { color: CHART_TEXT, fontSize: 11, formatter: (v: number) => (isMoney ? compactYen(v) : String(v)) },
      }),
      series: [{
        name: MEMBER_LABEL[chartMeasure] ?? chartMeasure,
        type: 'bar',
        data: values,
        barMaxWidth: 32,
        itemStyle: { color: CHART_COLORS[1], borderRadius: [3, 3, 0, 0] },
      }],
    };
  }, [result, primaryDim, chartMeasure]);

  return (
    <div className="space-y-4">
      <section aria-label="定型レポート一覧" className={cn(cardClass, 'p-4')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-medium">
              <BarChart3 className="size-4" aria-hidden="true" />
              定型レポート（取引先・業種・製品・パイプライン）
            </h2>
            <p className="mt-1 text-xs leading-5 text-fu-muted">
              すべての集計はあなたの閲覧可能範囲（階層・共有・金額権限）に従って実行されます。
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            {preset.filterKind === 'deal_stage' && (
              <div>
                <label htmlFor={filterSelectId} className="mb-1 block text-xs text-fu-muted">ステージ絞り込み</label>
                <select
                  id={filterSelectId}
                  value={filterValue}
                  onChange={(e) => {
                    setFilterValue(e.target.value);
                    runPreset(preset, e.target.value);
                  }}
                  className={selectClass}
                >
                  <option value="">すべて</option>
                  {(['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const).map((st) => (
                    <option key={st} value={st}>{stageLabel(st)}</option>
                  ))}
                </select>
              </div>
            )}
            {preset.filterKind === 'quote_status' && (
              <div>
                <label htmlFor={filterSelectId} className="mb-1 block text-xs text-fu-muted">見積ステータス絞り込み</label>
                <select
                  id={filterSelectId}
                  value={filterValue}
                  onChange={(e) => {
                    setFilterValue(e.target.value);
                    runPreset(preset, e.target.value);
                  }}
                  className={selectClass}
                >
                  <option value="">すべて</option>
                  {Object.entries(QUOTE_STATUS_LABEL).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </div>
            )}
            <Button
              type="button"
              size="sm"
              disabled={running}
              onClick={rerunActive}
            >
              <Play className="size-3.5" aria-hidden="true" />
              再実行
            </Button>
          </div>
        </div>

        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {PRESETS.map((p) => {
            const on = p.id === selectedPresetId;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  setSelectedPresetId(p.id);
                  setFilterValue('');
                  runPreset(p, '');
                }}
                className={cn(
                  'rounded-fu-md border px-3 py-2 text-left transition-colors focus-visible:-outline-offset-2',
                  on
                    ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text'
                    : 'border-fu-line bg-fu-surface text-fu-body hover:bg-fu-hover',
                )}
              >
                <span className="block text-xs font-medium">{p.label}</span>
                <span className="mt-0.5 block text-[11px] text-fu-muted">{p.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section aria-labelledby={resultHeadingId} className={cn(cardClass, 'p-4')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={resultHeadingId} className="text-sm font-medium">{activeTitle}</h3>
          <Badge tone="plain">{activeCube}</Badge>
        </div>
        {runError && (
          <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
            {runError}
          </p>
        )}
        {running ? (
          <Loading />
        ) : !result ? (
          !runError && <Empty>定型レポートを選んで実行してください。</Empty>
        ) : result.data.length === 0 ? (
          <Empty>該当するデータはありません。</Empty>
        ) : (
          <div className="mt-3 space-y-4">
            {result.data.length >= (activeQuery.limit ?? 50) && (
              <p role="status" className="rounded-fu-md border border-fu-line bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
                表示上限（{activeQuery.limit ?? 50}グループ）に達しました。すべてのグループが含まれていない可能性があります。絞り込み条件を追加してください。
              </p>
            )}
            {chartOption && chartMeasure && primaryDim && (
              <div className="h-[240px]">
                <EChart
                  option={chartOption}
                  className="h-full"
                  ariaLabel={`${activeTitle}の棒グラフ`}
                  fallbackText={result.data.map((row) => `${formatDimValue(primaryDim, row[primaryDim])}：${formatMeasureValue(chartMeasure, row[chartMeasure])}`).join('。')}
                />
              </div>
            )}
            <div tabIndex={0} role="region" aria-labelledby={resultHeadingId} className={table.wrap}>
              <table className={cn(table.table, 'min-w-[460px]')}>
                <caption className="sr-only">{activeTitle}の集計結果</caption>
                <thead>
                  <tr className={table.head}>
                    {result.dimensions.map((d) => (
                      <th key={d} scope="col" className={table.th}>{MEMBER_LABEL[d] ?? d}</th>
                    ))}
                    {result.measures.map((m) => (
                      <th key={m} scope="col" className={cn(table.th, 'text-right')}>{MEMBER_LABEL[m] ?? m}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.data.map((row, idx) => (
                    <tr key={idx} className={table.row}>
                      {result.dimensions.map((d, dIdx) => (
                        dIdx === 0 ? (
                          <th key={d} scope="row" className={cn(table.td, 'text-left font-medium text-fu-ink')}>
                            {formatDimValue(d, row[d])}
                          </th>
                        ) : (
                          <td key={d} className={table.td}>{formatDimValue(d, row[d])}</td>
                        )
                      ))}
                      {result.measures.map((m) => (
                        <td key={m} className={cn(table.td, 'text-right tabular-nums')}>
                          {formatMeasureValue(m, row[m])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
        <form
          aria-labelledby={saveFormHeadingId}
          onSubmit={(e) => void handleSave(e)}
          className={cn(cardClass, 'p-4')}
        >
          <h3 id={saveFormHeadingId} className="flex items-center gap-1.5 text-sm font-medium">
            <Save className="size-4" aria-hidden="true" />
            現在の条件を保存
          </h3>
          <div className="mt-3 space-y-3">
            <div>
              <label htmlFor={saveNameId} className="mb-1 block text-xs font-medium text-fu-body">
                レポート名
              </label>
              <input
                id={saveNameId}
                name="name"
                type="text"
                required
                maxLength={80}
                value={saveName}
                onChange={(e) => setSaveName(e.target.value)}
                placeholder="例：重点取引先パイプライン"
                className={cn(inputClass, 'w-full')}
              />
            </div>
            <div>
              <label htmlFor={saveScopeId} className="mb-1 block text-xs font-medium text-fu-body">
                公開範囲
              </label>
              <select
                id={saveScopeId}
                name="scope"
                value={canShareTeam ? saveScope : 'personal'}
                disabled={!canShareTeam}
                onChange={(e) => setSaveScope(e.target.value as 'personal' | 'team')}
                className={cn(selectClass, 'w-full')}
              >
                <option value="personal">自分のみ</option>
                {canShareTeam && <option value="team">チーム共有</option>}
              </select>
            </div>
            <Button type="submit" variant="primary" size="sm" disabled={saving || running || !saveName.trim()}>
              {saving ? '保存中…' : 'レポートを保存'}
            </Button>
          </div>
        </form>

        <section aria-labelledby={savedHeadingId} className={cn(cardClass, 'p-4')}>
          <h3 id={savedHeadingId} className="mb-2 text-sm font-medium">保存済みレポート</h3>
          <Stale error={savedError} />
          {!savedReports ? (
            <Loading error={savedError} />
          ) : savedReports.length === 0 ? (
            <Empty>保存済みレポートはまだありません。</Empty>
          ) : (
            <ul className="divide-y divide-fu-line">
              {savedReports.map((rep) => {
                const canDelete = rep.ownerId === me.user.id || me.isAdmin;
                return (
                  <li key={rep.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-medium text-fu-ink">{rep.name}</span>
                      <Badge tone={rep.scope === 'team' ? 'blue' : 'plain'}>
                        {rep.scope === 'team' ? 'チーム共有' : '自分のみ'}
                      </Badge>
                      <span className="text-fu-muted">{rep.cubeName}</span>
                    </div>
                    <div className="flex gap-1">
                      <Button
                        type="button"
                        size="sm"
                        disabled={running}
                        aria-label={`保存済みレポート「${rep.name}」を実行`}
                        onClick={() => void runSaved(rep)}
                      >
                        <Play className="size-3.5" aria-hidden="true" />
                        実行
                      </Button>
                      {canDelete && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          aria-label={`保存済みレポート「${rep.name}」を削除`}
                          onClick={() => void deleteSaved(rep)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          削除
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
