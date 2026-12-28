import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { Layers } from 'lucide-react';
import { type Stage, api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, table } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

export type StageChecklistItem = {
  id: string;
  label: string;
  required?: boolean;
};

export type PipelineStageConfig = {
  id?: string;
  key: Stage;
  label: string;
  category: 'open' | 'won' | 'lost';
  probability: number;
  stallDays: number;
  sort: number;
  exitCriteria?: { requiredFields?: string[]; minAmount?: number };
  checklistItems?: StageChecklistItem[];
};

export type PipelineConfig = {
  id: string;
  name: string;
  isDefault: boolean;
  stages: PipelineStageConfig[];
  createdAt: string;
  updatedAt: string;
};

const REQUIRED_FIELD_OPTIONS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'amount', label: '金額' },
  { key: 'close_date', label: '完了予定日' },
  { key: 'next_step', label: '次の一手' },
  { key: 'next_step_due_date', label: '次の一手の期限' },
  { key: 'primary_contact_id', label: '主担当者' },
  { key: 'lost_reason', label: '失注理由' },
];

type DraftStage = {
  key: Stage;
  enabled: boolean;
  label: string;
  category: 'open' | 'won' | 'lost';
  probability: string;
  stallDays: string;
  sort: string;
  requiredFields: string[];
  minAmount: string;
  checklistText: string;
  existingChecklist: StageChecklistItem[];
};

const DEFAULT_STAGES: DraftStage[] = [
  { key: 'contact', enabled: true, label: '初回接触', category: 'open', probability: '10', stallDays: '14', sort: '0', requiredFields: [], minAmount: '', checklistText: '', existingChecklist: [] },
  { key: 'discovery', enabled: true, label: 'ヒアリング', category: 'open', probability: '25', stallDays: '14', sort: '1', requiredFields: [], minAmount: '', checklistText: '', existingChecklist: [] },
  { key: 'proposal', enabled: true, label: '提案', category: 'open', probability: '50', stallDays: '14', sort: '2', requiredFields: [], minAmount: '', checklistText: '', existingChecklist: [] },
  { key: 'negotiation', enabled: true, label: '交渉', category: 'open', probability: '75', stallDays: '14', sort: '3', requiredFields: [], minAmount: '', checklistText: '', existingChecklist: [] },
  { key: 'won', enabled: true, label: '受注', category: 'won', probability: '100', stallDays: '14', sort: '4', requiredFields: [], minAmount: '', checklistText: '', existingChecklist: [] },
  { key: 'lost', enabled: true, label: '失注', category: 'lost', probability: '0', stallDays: '14', sort: '5', requiredFields: ['lost_reason'], minAmount: '', checklistText: '', existingChecklist: [] },
];

const CATEGORY_LABEL: Record<DraftStage['category'], string> = {
  open: '進行中',
  won: '受注（100%固定）',
  lost: '失注（0%固定）',
};

function draftFromPipeline(p: PipelineConfig): DraftStage[] {
  const byKey = new Map(p.stages.map((s) => [s.key, s]));
  return DEFAULT_STAGES.map((def) => {
    const existing = byKey.get(def.key);
    if (!existing) return { ...def, enabled: false };
    const existingChecklist = [...(existing.checklistItems ?? [])];
    return {
      key: def.key,
      enabled: true,
      label: existing.label,
      category: def.category,
      probability: def.key === 'won' ? '100' : def.key === 'lost' ? '0' : String(existing.probability),
      stallDays: String(existing.stallDays),
      sort: String(existing.sort),
      requiredFields: [...(existing.exitCriteria?.requiredFields ?? [])],
      minAmount: existing.exitCriteria?.minAmount !== undefined ? String(existing.exitCriteria.minAmount) : '',
      checklistText: existingChecklist.map((c) => c.label).join('\n'),
      existingChecklist,
    };
  });
}

export function PipelineSettingsPanel({ changed, say }: { changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const formHeadingId = useId();
  const listHeadingId = useId();
  const stageTableHeadingId = useId();
  const nameInputId = useId();

  const [pipelines, setPipelines] = useState<PipelineConfig[] | null>(null);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [stages, setStages] = useState<DraftStage[]>(() => DEFAULT_STAGES.map((s) => ({ ...s, requiredFields: [...s.requiredFields] })));

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: PipelineConfig[] }>('GET', '/pipelines');
      setPipelines(res.items ?? []);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setIsDefault(false);
    setStages(DEFAULT_STAGES.map((s) => ({ ...s, requiredFields: [...s.requiredFields] })));
    setFormError('');
  };

  const startEdit = (p: PipelineConfig) => {
    setEditingId(p.id);
    setName(p.name);
    setIsDefault(p.isDefault);
    setStages(draftFromPipeline(p));
    setFormError('');
  };

  const updateStage = (key: Stage, patch: Partial<DraftStage>) => {
    setStages((cur) => cur.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  };

  const toggleReqField = (key: Stage, field: string) => {
    setStages((cur) =>
      cur.map((s) => {
        if (s.key !== key) return s;
        const exists = s.requiredFields.includes(field);
        return {
          ...s,
          requiredFields: exists
            ? s.requiredFields.filter((f) => f !== field)
            : [...s.requiredFields, field],
        };
      }),
    );
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('パイプライン名を入力してください。');
      return;
    }
    const activeStages = stages.filter((s) => s.enabled);
    if (activeStages.length === 0) {
      setFormError('少なくとも1つのステージを有効にしてください。');
      return;
    }
    if (!activeStages.some((s) => s.category === 'open')) {
      setFormError('進行中（open）カテゴリのステージを1つ以上有効にしてください。');
      return;
    }
    const payloadStages = [];
    for (const s of activeStages) {
      const label = s.label.trim();
      if (!label) {
        setFormError(`ステージ（${s.key}）の表示名を入力してください。`);
        return;
      }
      const probability = s.key === 'won' ? 100 : s.key === 'lost' ? 0 : Number(s.probability);
      const stallDays = Number(s.stallDays);
      const sort = Number(s.sort);
      if (!Number.isInteger(probability) || probability < 0 || probability > 100) {
        setFormError(`ステージ「${label}」の確率は0〜100の整数で入力してください。`);
        return;
      }
      if (!Number.isInteger(stallDays) || stallDays < 1 || stallDays > 365) {
        setFormError(`ステージ「${label}」の停滞日数は1〜365の整数で入力してください。`);
        return;
      }
      if (!Number.isInteger(sort) || sort < 0 || sort > 1000) {
        setFormError(`ステージ「${label}」の順序は0〜1000の整数で入力してください。`);
        return;
      }
      const exitCriteria: { requiredFields?: string[]; minAmount?: number } = {};
      if (s.requiredFields.length > 0) exitCriteria.requiredFields = s.requiredFields;
      if (s.minAmount.trim() !== '') {
        const minAmount = Number(s.minAmount);
        if (!Number.isInteger(minAmount) || minAmount < 0) {
          setFormError(`ステージ「${label}」の最低金額は0以上の整数で入力してください。`);
          return;
        }
        exitCriteria.minAmount = minAmount;
      }
      const lines = s.checklistText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length > 20) {
        setFormError(`ステージ「${label}」のチェック項目は最大20件までです。`);
        return;
      }
      if (lines.some((line) => line.length > 120)) {
        setFormError(`ステージ「${label}」のチェック項目は1件120文字までです。`);
        return;
      }
      const reservedIds = new Set(s.existingChecklist.map((c) => c.id));
      const existingQueues = new Map<string, StageChecklistItem[]>();
      for (const c of s.existingChecklist) {
        const list = existingQueues.get(c.label) ?? [];
        list.push(c);
        existingQueues.set(c.label, list);
      }
      // First pass: preserve IDs/required flags for retained items before allocating any new IDs.
      const resolved: Array<StageChecklistItem | null> = lines.map((line) => {
        const queue = existingQueues.get(line);
        const matched = queue?.shift();
        return matched ? { id: matched.id, label: line, required: matched.required ?? false } : null;
      });
      // Second pass: assign globally fresh, non-recycled IDs for new items so deleted IDs never collide with saved completions.
      const makeFreshChecklistId = (): string => {
        if (typeof globalThis.crypto?.randomUUID === 'function') {
          return `chk_${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
        }
        return `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      };
      const checklistItems: StageChecklistItem[] = resolved.map((item) => {
        if (item) return item;
        let id = makeFreshChecklistId();
        while (reservedIds.has(id)) {
          id = makeFreshChecklistId();
        }
        reservedIds.add(id);
        return { id, label: '', required: false };
      }).map((item, idx) => ({ ...item, label: lines[idx] }));
      payloadStages.push({
        key: s.key,
        label,
        category: s.category,
        probability,
        stallDays,
        sort,
        exitCriteria,
        checklistItems,
      });
    }

    setBusy(true);
    setFormError('');
    try {
      if (editingId) {
        await api('PATCH', `/pipelines/${editingId}`, {
          name: trimmed,
          isDefault,
          stages: payloadStages,
        });
        say(`パイプライン「${trimmed}」を更新しました。`);
      } else {
        await api('POST', '/pipelines', {
          name: trimmed,
          isDefault,
          stages: payloadStages,
        });
        say(`パイプライン「${trimmed}」を作成しました。`);
      }
      resetForm();
      await load();
      changed();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const makeDefault = async (p: PipelineConfig) => {
    setBusy(true);
    setError('');
    try {
      await api('PATCH', `/pipelines/${p.id}`, { isDefault: true });
      if (editingId !== null) setIsDefault(editingId === p.id);
      await load();
      changed();
      say(`パイプライン「${p.name}」を既定に設定しました。`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const archive = async (p: PipelineConfig) => {
    if (!window.confirm(`パイプライン「${p.name}」をアーカイブしますか？`)) return;
    setBusy(true);
    setError('');
    try {
      await api('DELETE', `/pipelines/${p.id}`);
      if (editingId === p.id) resetForm();
      await load();
      changed();
      say(`パイプライン「${p.name}」をアーカイブしました。`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Layers}
        title="パイプライン・ステージ設定（名称・順序・移行条件）"
        description="6 つの標準ステージキー（初回接触〜失注）の表示名・順序・確率・停滞日数・移行条件（Entry Criteria：対象ステージへ移る際に満たすべき必須項目・最低金額）を設定します。受注は won / 100%、失注は lost / 0% 固定で、商談が使用中のステージは除外できません。"
      />
      <SettingsBody>
        <Stale error={error} />
        {!pipelines ? (
          <Loading error={error} />
        ) : (
          <div className="space-y-6">
            <div>
              <h3 id={listHeadingId} className="mb-2 text-sm font-medium">
                登録済みのパイプライン
              </h3>
              {pipelines.length === 0 ? (
                <Empty>登録済みのパイプラインはありません。既定の 6 ステージが使用されます。</Empty>
              ) : (
                <div tabIndex={0} role="region" aria-labelledby={listHeadingId} className={table.wrap}>
                  <table className={cn(table.table, 'min-w-[680px]')}>
                    <caption className="sr-only">登録済みのパイプライン一覧</caption>
                    <thead>
                      <tr className={table.head}>
                        <th scope="col" className={table.th}>パイプライン名</th>
                        <th scope="col" className={table.th}>ステージ構成</th>
                        <th scope="col" className={table.th}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pipelines.map((p) => (
                        <tr key={p.id} className={table.row}>
                          <th scope="row" className={cn(table.td, 'text-left font-medium text-fu-ink')}>
                            <div className="flex flex-wrap items-center gap-2">
                              <span>{p.name}</span>
                              {p.isDefault && <Badge tone="blue">既定</Badge>}
                            </div>
                          </th>
                          <td className={table.td}>
                            <div className="flex flex-wrap gap-1">
                              {[...p.stages]
                                .sort((a, b) => a.sort - b.sort)
                                .map((s) => (
                                  <Badge key={s.key} tone="plain">
                                    {s.label}（{s.probability}%）
                                  </Badge>
                                ))}
                            </div>
                          </td>
                          <td className={table.td}>
                            <div className="flex flex-wrap gap-1">
                              <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                aria-label={`パイプライン「${p.name}」を編集`}
                                onClick={() => startEdit(p)}
                              >
                                編集
                              </Button>
                              {!p.isDefault && (
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={busy}
                                  aria-label={`パイプライン「${p.name}」を既定に設定`}
                                  onClick={() => void makeDefault(p)}
                                >
                                  既定に設定
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                aria-label={`パイプライン「${p.name}」をアーカイブ`}
                                onClick={() => void archive(p)}
                              >
                                アーカイブ
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <form
              aria-labelledby={formHeadingId}
              onSubmit={(e) => void submit(e)}
              className="rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={formHeadingId} className="text-sm font-medium">
                  {editingId ? 'パイプラインを編集' : 'パイプラインを追加'}
                </h3>
                {editingId && (
                  <Button type="button" size="sm" variant="outline" onClick={resetForm}>
                    編集をキャンセル
                  </Button>
                )}
              </div>
              {formError && (
                <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
                  {formError}
                </p>
              )}
              <div className="mt-3 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                <div>
                  <label htmlFor={nameInputId} className="mb-1 block text-xs font-medium text-fu-body">
                    パイプライン名
                  </label>
                  <input
                    id={nameInputId}
                    name="name"
                    type="text"
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (formError) setFormError('');
                    }}
                    placeholder="例：法人エンタープライズ営業"
                    className={cn(inputClass, 'w-full')}
                  />
                </div>
                <label className="inline-flex items-center gap-2 pb-2 text-xs font-medium text-fu-body">
                  <input
                    type="checkbox"
                    checked={isDefault}
                    onChange={(e) => setIsDefault(e.target.checked)}
                  />
                  新規商談の既定パイプラインにする
                </label>
              </div>

              <h4 id={stageTableHeadingId} className="mt-4 mb-2 text-xs font-medium text-fu-body">
                ステージ設定（キーは標準 6 種固定）
              </h4>
              <div tabIndex={0} role="region" aria-labelledby={stageTableHeadingId} className={table.wrap}>
                <table className={cn(table.table, 'min-w-[820px] bg-fu-surface')}>
                  <caption className="sr-only">パイプラインの各ステージ設定</caption>
                  <thead>
                    <tr className={table.head}>
                      <th scope="col" className={table.th}>有効</th>
                      <th scope="col" className={table.th}>標準キー・区分</th>
                      <th scope="col" className={table.th}>表示名</th>
                      <th scope="col" className={table.th}>順序</th>
                      <th scope="col" className={table.th}>確率（%）</th>
                      <th scope="col" className={table.th}>停滞日数</th>
                      <th scope="col" className={table.th}>移行条件（必須項目・最低金額）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stages.map((s) => {
                      const lockedOutcome = s.key === 'won' || s.key === 'lost';
                      return (
                        <tr key={s.key} className={table.row}>
                          <td className={table.td}>
                            <input
                              type="checkbox"
                              aria-label={`${s.key}を有効にする`}
                              checked={s.enabled}
                              onChange={(e) => updateStage(s.key, { enabled: e.target.checked })}
                            />
                          </td>
                          <th scope="row" className={cn(table.td, 'text-left whitespace-nowrap')}>
                            <span className="font-mono text-xs text-fu-ink">{s.key}</span>
                            <span className="block text-[11px] font-normal text-fu-muted">
                              {CATEGORY_LABEL[s.category]}
                            </span>
                          </th>
                          <td className={table.td}>
                            <input
                              type="text"
                              aria-label={`${s.key}の表示名`}
                              maxLength={40}
                              disabled={!s.enabled}
                              value={s.label}
                              onChange={(e) => updateStage(s.key, { label: e.target.value })}
                              className={cn(inputClass, 'w-32')}
                            />
                          </td>
                          <td className={table.td}>
                            <input
                              type="number"
                              aria-label={`${s.key}の順序`}
                              min={0}
                              max={1000}
                              step={1}
                              disabled={!s.enabled}
                              value={s.sort}
                              onChange={(e) => updateStage(s.key, { sort: e.target.value })}
                              className={cn(inputClass, 'w-16 tabular-nums')}
                            />
                          </td>
                          <td className={table.td}>
                            <input
                              type="number"
                              aria-label={`${s.key}の確率`}
                              min={0}
                              max={100}
                              step={1}
                              disabled={!s.enabled || lockedOutcome}
                              value={lockedOutcome ? (s.key === 'won' ? '100' : '0') : s.probability}
                              onChange={(e) => updateStage(s.key, { probability: e.target.value })}
                              className={cn(inputClass, 'w-16 tabular-nums')}
                            />
                          </td>
                          <td className={table.td}>
                            <input
                              type="number"
                              aria-label={`${s.key}の停滞日数`}
                              min={1}
                              max={365}
                              step={1}
                              disabled={!s.enabled}
                              value={s.stallDays}
                              onChange={(e) => updateStage(s.key, { stallDays: e.target.value })}
                              className={cn(inputClass, 'w-16 tabular-nums')}
                            />
                          </td>
                          <td className={table.td}>
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                              {REQUIRED_FIELD_OPTIONS.map((opt) => (
                                <label key={opt.key} className="inline-flex items-center gap-1 whitespace-nowrap">
                                  <input
                                    type="checkbox"
                                    disabled={!s.enabled}
                                    checked={s.requiredFields.includes(opt.key)}
                                    onChange={() => toggleReqField(s.key, opt.key)}
                                  />
                                  {opt.label}
                                </label>
                              ))}
                              <label className="inline-flex items-center gap-1 whitespace-nowrap text-fu-muted">
                                最低金額（円）
                                <input
                                  type="number"
                                  aria-label={`${s.key}の最低金額`}
                                  min={0}
                                  step={1}
                                  disabled={!s.enabled}
                                  value={s.minAmount}
                                  onChange={(e) => updateStage(s.key, { minAmount: e.target.value })}
                                  placeholder="なし"
                                  className={cn(inputClass, 'w-28 tabular-nums')}
                                />
                              </label>
                            </div>
                            <label className="mt-2 block text-[11px] text-fu-muted">
                              ステージ別チェックリスト（1行1項目・最大20件）
                              <textarea
                                aria-label={`${s.key}のチェックリスト`}
                                rows={2}
                                disabled={!s.enabled}
                                value={s.checklistText}
                                onChange={(e) => updateStage(s.key, { checklistText: e.target.value })}
                                placeholder={'例：\n決裁者を確認\n課題・予算をヒアリング'}
                                className={cn(inputClass, 'mt-1 h-auto min-h-[52px] w-full py-1.5 text-xs leading-5')}
                              />
                            </label>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-4 flex justify-end gap-2">
                {editingId && (
                  <Button type="button" size="sm" variant="outline" onClick={resetForm}>
                    キャンセル
                  </Button>
                )}
                <Button type="submit" variant="primary" size="sm" disabled={busy}>
                  {busy ? '保存中…' : editingId ? '変更を保存' : 'パイプラインを作成'}
                </Button>
              </div>
            </form>
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
