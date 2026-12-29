import { Zap } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { api, useData } from '@/lib/api';
import { stageLabel, when } from '@/lib/format';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type TemplateParam = {
  key: string;
  label: string;
  type: 'integer' | 'text' | 'select';
  defaultValue: string | number;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: string[];
};
type AutomationTemplate = {
  id: string;
  label: string;
  description: string;
  triggerEvent: string;
  params: TemplateParam[];
};
type AutomationRule = {
  id: string;
  name: string;
  scope: 'tenant' | 'team';
  enabled: boolean;
  triggerEvent: string;
  actions: Array<{ type: string; title?: string; nextStep?: string }>;
  createdAt: string;
  updatedAt: string;
};
type AutomationRun = {
  id: string;
  ruleId: string;
  eventId: number;
  depth: number;
  status: 'matched' | 'skipped' | 'failed';
  actionsExecuted: number;
  errorCode: string | null;
  createdAt: string;
};

const TRIGGER_LABEL: Record<string, string> = {
  'deal.created': '商談作成',
  'deal.stage_changed': '商談ステージ変更',
  'opportunity.closed_won': '受注確定',
  'deal.updated': '商談更新',
  'quote.approval_requested': '見積承認依頼',
};
const PRIORITY_LABEL: Record<string, string> = { low: '低', normal: '通常', high: '高' };
const RUN_BADGE: Record<string, { label: string; tone: 'green' | 'plain' | 'red' }> = {
  matched: { label: '実行済み', tone: 'green' },
  skipped: { label: 'スキップ', tone: 'plain' },
  failed: { label: '失敗', tone: 'red' },
};

function actionSummary(a: { type: string; title?: string; nextStep?: string }): string {
  if (a.type === 'create_task') return `タスク作成: ${a.title ?? ''}`;
  if (a.type === 'send_notification') return `通知送信: ${a.title ?? ''}`;
  if (a.type === 'update_deal_next_step') return `次の一手: ${a.nextStep ?? ''}`;
  return a.type;
}

export function AutomationPanel({ isAdmin, say }: { isAdmin: boolean; say: (m: string, bad?: boolean) => void }) {
  const [tab, setTab] = useState<'rules' | 'create' | 'runs'>('rules');
  const { data: rulesData, error: rulesErr, reload: reloadRules } = useData<{ items: AutomationRule[] }>('/automation/rules');
  const { data: tplData, error: tplErr } = useData<{ items: AutomationTemplate[] }>('/automation/templates');
  const { data: runsData, error: runsErr, reload: reloadRuns } = useData<{ items: AutomationRun[] }>('/automation/runs');

  const templates = tplData?.items ?? [];
  const rules = rulesData?.items ?? [];
  const runs = runsData?.items ?? [];
  const ruleNameById = new Map(rules.map((r) => [r.id, r.name]));

  const [selectedId, setSelectedId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [scope, setScope] = useState<'tenant' | 'team'>(isAdmin ? 'tenant' : 'team');
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');

  const selectedTpl = templates.find((t) => t.id === selectedId) ?? templates[0] ?? null;

  useEffect(() => {
    if (!selectedTpl) return;
    if (!selectedId) setSelectedId(selectedTpl.id);
    setRuleName((prev) => prev || selectedTpl.label);
    const defaults: Record<string, string> = {};
    for (const p of selectedTpl.params) {
      defaults[p.key] = String(p.defaultValue);
    }
    setParamValues(defaults);
  }, [selectedTpl?.id]);

  const selectTemplate = (id: string) => {
    if (id === selectedTpl?.id) return;
    setSelectedId(id);
    const found = templates.find((t) => t.id === id);
    if (found) {
      setRuleName(found.label);
      const defaults: Record<string, string> = {};
      for (const p of found.params) defaults[p.key] = String(p.defaultValue);
      setParamValues(defaults);
    }
  };

  const createFromTemplate = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedTpl) return;
    setBusy('create');
    try {
      const params: Record<string, string | number> = {};
      for (const p of selectedTpl.params) {
        const raw = paramValues[p.key] ?? String(p.defaultValue);
        params[p.key] = p.type === 'integer' ? Number(raw) : raw;
      }
      await api('POST', '/automation/rules/from-template', {
        templateId: selectedTpl.id,
        name: ruleName.trim(),
        scope: isAdmin ? scope : 'team',
        enabled: true,
        params,
      });
      await reloadRules();
      setTab('rules');
      say('テンプレートから自動化ルールを作成しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const toggleRule = async (rule: AutomationRule) => {
    setBusy(`toggle:${rule.id}`);
    try {
      await api('PATCH', `/automation/rules/${rule.id}`, { enabled: !rule.enabled });
      await reloadRules();
      say(`「${rule.name}」を${rule.enabled ? '無効化' : '有効化'}しました。`);
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const removeRule = async (rule: AutomationRule) => {
    if (!window.confirm(`自動化ルール「${rule.name}」を削除しますか？`)) return;
    setBusy(`del:${rule.id}`);
    try {
      await api('DELETE', `/automation/rules/${rule.id}`);
      await reloadRules();
      say('自動化ルールを削除しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const optionLabel = (key: string, opt: string) => {
    if (key === 'targetStage') return stageLabel(opt);
    if (key === 'priority') return PRIORITY_LABEL[opt] ?? opt;
    return opt;
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Zap}
        title="自動化ルール"
        description="定型テンプレートを選んでフォーム入力するだけで、商談作成・ステージ変更・見積承認依頼に応じた自動処理を設定できます。条件式の直接編集は不要です。上長のルールは作成者が閲覧・編集可能な商談のみに適用されます。"
      />
      <SettingsBody>
        <Stale error={rulesErr || tplErr || runsErr} />
        <div role="tablist" aria-label="自動化タブ" className="mb-5 flex flex-wrap gap-2 border-b border-fu-line pb-3">
          <Button size="sm" variant={tab === 'rules' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'rules'} onClick={() => setTab('rules')}>
            ルール一覧（{rules.length}）
          </Button>
          <Button size="sm" variant={tab === 'create' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'create'} onClick={() => setTab('create')}>
            テンプレートから作成
          </Button>
          <Button size="sm" variant={tab === 'runs' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'runs'} onClick={() => { setTab('runs'); void reloadRuns(); }}>
            実行履歴
          </Button>
        </div>

        {tab === 'rules' && (
          !rulesData ? <Loading error={rulesErr} /> : rules.length === 0 ? (
            <Empty>登録済みの自動化ルールはありません。「テンプレートから作成」から追加できます。</Empty>
          ) : (
            <div className={table.wrap}>
              <table className={cn(table.table, 'min-w-[720px]')}>
                <thead>
                  <tr className={table.head}>
                    <th className={table.th}>ルール名</th>
                    <th className={table.th}>トリガー</th>
                    <th className={table.th}>範囲</th>
                    <th className={table.th}>アクション</th>
                    <th className={table.th}>状態</th>
                    <th className={table.th}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((r) => (
                    <tr key={r.id} className={table.row}>
                      <td className={table.td}><p className="font-medium">{r.name}</p></td>
                      <td className={table.td}><Badge tone="plain">{TRIGGER_LABEL[r.triggerEvent] ?? r.triggerEvent}</Badge></td>
                      <td className={table.td}><Badge tone={r.scope === 'tenant' ? 'blue' : 'plain'}>{r.scope === 'tenant' ? '全社' : '担当範囲'}</Badge></td>
                      <td className={table.td}>
                        <ul className="space-y-0.5 text-xs text-fu-muted">
                          {r.actions.map((a, idx) => <li key={idx}>{actionSummary(a)}</li>)}
                        </ul>
                      </td>
                      <td className={table.td}><Badge tone={r.enabled ? 'green' : 'plain'}>{r.enabled ? '有効' : '停止中'}</Badge></td>
                      <td className={table.td}>
                        <div className="flex gap-1.5">
                          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void toggleRule(r)}>
                            {r.enabled ? '停止' : '有効化'}
                          </Button>
                          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void removeRule(r)}>
                            削除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}

        {tab === 'create' && (
          !tplData ? <Loading error={tplErr} /> : selectedTpl && (
            <form onSubmit={(e) => void createFromTemplate(e)} className="space-y-4">
              <div className="grid gap-3 md:grid-cols-2">
                {templates.map((t) => {
                  const active = t.id === selectedTpl.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => selectTemplate(t.id)}
                      className={cn(
                        'rounded-fu-md border p-3 text-left transition-colors',
                        active ? 'border-fu-accent bg-fu-accent-soft/40' : 'border-fu-line bg-fu-surface hover:bg-fu-hover',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-medium text-fu-ink">{t.label}</p>
                        <Badge tone="plain">{TRIGGER_LABEL[t.triggerEvent] ?? t.triggerEvent}</Badge>
                      </div>
                      <p className="mt-1 text-xs leading-5 text-fu-muted">{t.description}</p>
                    </button>
                  );
                })}
              </div>

              <div className="grid gap-4 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-2">
                <label className="text-xs text-fu-muted sm:col-span-2">
                  ルール名
                  <input
                    aria-label="自動化ルール名"
                    value={ruleName}
                    onChange={(e) => setRuleName(e.target.value)}
                    required
                    maxLength={80}
                    className={cn(inputClass, 'mt-1 w-full')}
                  />
                </label>
                {isAdmin && (
                  <label className="text-xs text-fu-muted sm:col-span-2">
                    適用範囲
                    <select aria-label="自動化適用範囲" value={scope} onChange={(e) => setScope(e.target.value as 'tenant' | 'team')} className={cn(selectClass, 'mt-1 w-full')}>
                      <option value="tenant">全社（管理者限定）</option>
                      <option value="team">担当範囲のみ</option>
                    </select>
                  </label>
                )}
                {selectedTpl.params.map((p) => (
                  <label key={p.key} className="text-xs text-fu-muted">
                    {p.label}
                    {p.type === 'select' ? (
                      <select
                        aria-label={p.label}
                        value={paramValues[p.key] ?? String(p.defaultValue)}
                        onChange={(e) => setParamValues((v) => ({ ...v, [p.key]: e.target.value }))}
                        className={cn(selectClass, 'mt-1 w-full')}
                      >
                        {(p.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>{optionLabel(p.key, opt)}</option>
                        ))}
                      </select>
                    ) : p.type === 'integer' ? (
                      <input
                        aria-label={p.label}
                        type="number"
                        min={p.min}
                        max={p.max}
                        step={1}
                        required
                        value={paramValues[p.key] ?? String(p.defaultValue)}
                        onChange={(e) => setParamValues((v) => ({ ...v, [p.key]: e.target.value }))}
                        className={cn(inputClass, 'mt-1 w-full tabular-nums')}
                      />
                    ) : (
                      <input
                        aria-label={p.label}
                        type="text"
                        maxLength={p.maxLength}
                        required={p.key !== 'notifyBody'}
                        value={paramValues[p.key] ?? String(p.defaultValue)}
                        onChange={(e) => setParamValues((v) => ({ ...v, [p.key]: e.target.value }))}
                        className={cn(inputClass, 'mt-1 w-full')}
                      />
                    )}
                  </label>
                ))}
                <div className="flex items-end sm:col-span-2">
                  <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)}>
                    {busy === 'create' ? '作成中…' : 'このテンプレートでルールを作成'}
                  </Button>
                </div>
              </div>
            </form>
          )
        )}

        {tab === 'runs' && (
          !runsData ? <Loading error={runsErr} /> : runs.length === 0 ? (
            <Empty>まだ自動化ルールの実行履歴はありません。</Empty>
          ) : (
            <div className={table.wrap}>
              <table className={cn(table.table, 'min-w-[680px]')}>
                <thead>
                  <tr className={table.head}>
                    <th className={table.th}>日時</th>
                    <th className={table.th}>ルール</th>
                    <th className={table.th}>結果</th>
                    <th className={table.th}>実行アクション数</th>
                    <th className={table.th}>コード</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => {
                    const badge = RUN_BADGE[run.status] ?? { label: run.status, tone: 'plain' as const };
                    return (
                      <tr key={run.id} className={table.row}>
                        <td className={cn(table.td, 'text-xs text-fu-muted tabular-nums')}>{when(run.createdAt)}</td>
                        <td className={table.td}>{ruleNameById.get(run.ruleId) ?? run.ruleId.slice(0, 8)}</td>
                        <td className={table.td}><Badge tone={badge.tone}>{badge.label}</Badge></td>
                        <td className={cn(table.td, 'tabular-nums')}>{run.actionsExecuted}</td>
                        <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{run.errorCode ?? '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        )}
      </SettingsBody>
    </section>
  );
}
