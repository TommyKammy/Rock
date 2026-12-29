import { Boxes, Play, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useRef, useState } from 'react';
import { api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

export type CustomObjectField = {
  id: string;
  objectDefId: string;
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'integer' | 'date' | 'boolean' | 'select' | 'lookup_account' | 'lookup_deal' | 'formula';
  options: string[];
  formulaExpr: string | null;
  formulaReturnType: 'number' | 'text' | 'boolean' | null;
  required: boolean;
  active: boolean;
  sort: number;
  revision: number;
};

export type CustomObjectDef = {
  id: string;
  key: string;
  label: string;
  pluralLabel: string;
  description: string;
  visibilityScope: 'tenant_wide' | 'owner_hierarchy';
  active: boolean;
  revision: number;
  fields: CustomObjectField[];
};

const FIELD_TYPES = [
  ['text', 'テキスト'],
  ['textarea', '長文'],
  ['number', '数値'],
  ['integer', '整数'],
  ['date', '日付'],
  ['boolean', 'はい/いいえ'],
  ['select', '選択肢'],
  ['lookup_account', '取引先参照'],
  ['lookup_deal', '商談参照'],
  ['formula', '数式 (CEL)'],
] as const;

export function CustomObjectsAdminPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<{ items: CustomObjectDef[] }>('/custom-objects?includeArchived=1', { pollMs: null });
  const objects = data?.items ?? [];

  const [objKey, setObjKey] = useState('');
  const [objLabel, setObjLabel] = useState('');
  const [objScope, setObjScope] = useState<'owner_hierarchy' | 'tenant_wide'>('owner_hierarchy');
  const [selectedKey, setSelectedKey] = useState('');

  const [fieldKey, setFieldKey] = useState('');
  const [fieldLabel, setFieldLabel] = useState('');
  const [fieldType, setFieldType] = useState<CustomObjectField['type']>('text');
  const [fieldOptions, setFieldOptions] = useState('');
  const [fieldRequired, setFieldRequired] = useState(false);
  const [formulaExpr, setFormulaExpr] = useState('');
  const [formulaReturnType, setFormulaReturnType] = useState<'number' | 'text' | 'boolean'>('number');
  const [sampleJson, setSampleJson] = useState('{}');
  const [previewResult, setPreviewResult] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const previewSeqRef = useRef(0);
  const invalidatePreview = () => {
    previewSeqRef.current += 1;
    setPreviewResult(null);
    setBusy((prev) => (prev === 'preview' ? '' : prev));
  };

  const activeObj = objects.find((o) => o.key === selectedKey) ?? objects.find((o) => o.active) ?? null;

  const createObject = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('obj');
    try {
      const created = await api<CustomObjectDef>('POST', '/custom-objects', {
        key: objKey.trim().toLowerCase(),
        label: objLabel.trim(),
        pluralLabel: objLabel.trim(),
        visibilityScope: objScope,
      });
      setObjKey('');
      setObjLabel('');
      setSelectedKey(created.key);
      reload();
      say(`カスタムオブジェクト「${created.label}」を作成しました。`);
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const archiveObject = async (o: CustomObjectDef) => {
    if (!window.confirm(`「${o.label}」を無効化しますか？`)) return;
    setBusy(`arch:${o.key}`);
    try {
      await api('POST', `/custom-objects/${o.key}/archive`, { revision: o.revision });
      reload();
      say(`「${o.label}」を無効化しました。`);
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const addField = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeObj) return;
    setBusy('field');
    try {
      const payload: Record<string, unknown> = {
        key: fieldKey.trim().toLowerCase(),
        label: fieldLabel.trim(),
        type: fieldType,
        required: fieldType === 'formula' ? false : fieldRequired,
      };
      if (fieldType === 'select') {
        payload.options = fieldOptions.split(',').map((s) => s.trim()).filter(Boolean);
      }
      if (fieldType === 'formula') {
        payload.formulaExpr = formulaExpr.trim();
        payload.formulaReturnType = formulaReturnType;
      }
      await api<CustomObjectField>('POST', `/custom-objects/${activeObj.key}/fields`, payload);
      setFieldKey('');
      setFieldLabel('');
      setFieldOptions('');
      setFormulaExpr('');
      setFieldRequired(false);
      setPreviewResult(null);
      reload();
      say('カスタム項目を追加しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const deleteField = async (f: CustomObjectField) => {
    if (!activeObj || !window.confirm(`項目「${f.label}」を削除しますか？`)) return;
    setBusy(`delf:${f.id}`);
    try {
      await api('DELETE', `/custom-objects/${activeObj.key}/fields/${f.id}`);
      reload();
      say('項目を削除しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const runPreview = async () => {
    if (!activeObj || !formulaExpr.trim()) return;
    const seq = ++previewSeqRef.current;
    setBusy('preview');
    setPreviewResult(null);
    try {
      let sampleValues: Record<string, unknown> = {};
      try {
        sampleValues = JSON.parse(sampleJson || '{}') as Record<string, unknown>;
      } catch {
        say('サンプル値の JSON 形式が正しくありません。', true);
        return;
      }
      const res = await api<{ ok: boolean; value: unknown; errorCode?: string }>('POST', `/custom-objects/${activeObj.key}/formula-preview`, {
        formulaExpr: formulaExpr.trim(),
        formulaReturnType,
        sampleValues,
      });
      if (seq !== previewSeqRef.current) return;
      setPreviewResult(res.ok ? `結果: ${JSON.stringify(res.value)}` : `評価エラー: ${res.errorCode ?? 'ERROR'}`);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      say((err as Error).message, true);
    } finally {
      if (seq === previewSeqRef.current) setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Boxes}
        title="カスタムオブジェクト・数式"
        description="標準オブジェクト以外の独自データ（最大 20 件）と項目（最大 40 件／取引先・商談参照・安全な CEL 数式）を定義できます。契約・資産・ケースは標準テーブルで管理されます。"
      />
      <SettingsBody>
        <Stale error={error} />
        <form onSubmit={(e) => void createObject(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-3">
          <label className="text-xs text-fu-muted">
            オブジェクトキー
            <input aria-label="オブジェクトキー" value={objKey} onChange={(e) => setObjKey(e.target.value)} required placeholder="project" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
          </label>
          <label className="text-xs text-fu-muted">
            表示名
            <input aria-label="表示名" value={objLabel} onChange={(e) => setObjLabel(e.target.value)} required placeholder="導入プロジェクト" className={cn(inputClass, 'mt-1 w-full')} />
          </label>
          <label className="text-xs text-fu-muted">
            可視範囲
            <select aria-label="可視範囲" value={objScope} onChange={(e) => setObjScope(e.target.value as 'owner_hierarchy' | 'tenant_wide')} className={cn(selectClass, 'mt-1 w-full')}>
              <option value="owner_hierarchy">担当者と上長のみ</option>
              <option value="tenant_wide">全社閲覧可（編集は担当・上長・管理者）</option>
            </select>
          </label>
          <div className="sm:col-span-3">
            <Button type="submit" variant="primary" disabled={busy === 'obj'}>
              <Plus className="size-3.5" />オブジェクトを追加
            </Button>
          </div>
        </form>

        <div className="mt-5">
          {!data && !error && <Loading />}
          {data && objects.length === 0 && <Empty>カスタムオブジェクトはまだ登録されていません。</Empty>}
          {objects.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {objects.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => { invalidatePreview(); setSelectedKey(o.key); }}
                  className={cn(
                    'rounded-full border px-3 py-1 text-xs font-medium',
                    activeObj?.key === o.key
                      ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text'
                      : 'border-fu-line-strong bg-fu-surface text-fu-body hover:bg-fu-hover',
                  )}
                >
                  {o.label}（{o.key}）{!o.active && ' [無効]'}
                </button>
              ))}
            </div>
          )}
        </div>

        {activeObj && (
          <div className="mt-4 rounded-fu-md border border-fu-line bg-fu-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">{activeObj.label}（{activeObj.key}）</h3>
                <p className="mt-0.5 text-xs text-fu-muted">
                  可視範囲: {activeObj.visibilityScope === 'owner_hierarchy' ? '担当者と上長のみ' : '全社閲覧可'} / rev {activeObj.revision}
                </p>
              </div>
              {activeObj.active && (
                <Button size="sm" variant="outline" disabled={busy === `arch:${activeObj.key}`} onClick={() => void archiveObject(activeObj)}>
                  無効化する
                </Button>
              )}
            </div>

            <form onSubmit={(e) => void addField(e)} className="mt-4 grid gap-3 rounded-fu-md bg-fu-sunken/50 p-3 sm:grid-cols-3">
              <label className="text-xs text-fu-muted">
                項目キー
                <input aria-label="項目キー" value={fieldKey} onChange={(e) => setFieldKey(e.target.value)} required placeholder="budget" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
              </label>
              <label className="text-xs text-fu-muted">
                項目ラベル
                <input aria-label="項目ラベル" value={fieldLabel} onChange={(e) => setFieldLabel(e.target.value)} required placeholder="予算" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted">
                項目型
                <select aria-label="項目型" value={fieldType} onChange={(e) => setFieldType(e.target.value as CustomObjectField['type'])} className={cn(selectClass, 'mt-1 w-full')}>
                  {FIELD_TYPES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </label>
              {fieldType === 'select' && (
                <label className="text-xs text-fu-muted sm:col-span-3">
                  選択肢（カンマ区切り）
                  <input aria-label="選択肢" value={fieldOptions} onChange={(e) => setFieldOptions(e.target.value)} placeholder="計画,進行中,完了" className={cn(inputClass, 'mt-1 w-full')} />
                </label>
              )}
              {fieldType === 'formula' && (
                <>
                  <label className="text-xs text-fu-muted sm:col-span-2">
                    数式 (CEL)（例: record.budget - record.spent）
                    <input aria-label="数式" value={formulaExpr} onChange={(e) => { invalidatePreview(); setFormulaExpr(e.target.value); }} required placeholder="record.budget - record.spent" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
                  </label>
                  <label className="text-xs text-fu-muted">
                    戻り型
                    <select aria-label="数式の戻り型" value={formulaReturnType} onChange={(e) => { invalidatePreview(); setFormulaReturnType(e.target.value as 'number' | 'text' | 'boolean'); }} className={cn(selectClass, 'mt-1 w-full')}>
                      <option value="number">数値 (number)</option>
                      <option value="text">文字列 (text)</option>
                      <option value="boolean">真偽値 (boolean)</option>
                    </select>
                  </label>
                  <label className="text-xs text-fu-muted sm:col-span-2">
                    プレビュー用サンプル JSON
                    <input aria-label="サンプルJSON" value={sampleJson} onChange={(e) => { invalidatePreview(); setSampleJson(e.target.value); }} placeholder='{"budget":1000,"spent":250}' className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
                  </label>
                  <div className="flex items-end gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={busy === 'preview'} onClick={() => void runPreview()}>
                      <Play className="size-3.5" />試算
                    </Button>
                    {previewResult && <span className="text-xs font-medium text-fu-ink">{previewResult}</span>}
                  </div>
                </>
              )}
              {fieldType !== 'formula' && (
                <label className="flex items-center gap-2 text-xs text-fu-body sm:col-span-3">
                  <input type="checkbox" checked={fieldRequired} onChange={(e) => setFieldRequired(e.target.checked)} />
                  必須項目にする
                </label>
              )}
              <div className="sm:col-span-3">
                <Button type="submit" size="sm" variant="primary" disabled={busy === 'field'}>
                  <Plus className="size-3.5" />項目を追加
                </Button>
              </div>
            </form>

            <div className="mt-4 space-y-2">
              {activeObj.fields.length === 0 ? (
                <p className="text-xs text-fu-muted">登録済みの項目はありません。</p>
              ) : activeObj.fields.map((f) => (
                <div key={f.id} className="flex flex-wrap items-center justify-between gap-2 rounded-fu-md border border-fu-line px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <span className="font-medium text-fu-ink">{f.label}</span>
                    <span className="ml-1.5 font-mono text-[11px] text-fu-muted">{f.key}</span>
                    <span className="ml-2"><Badge tone="plain">{f.type}</Badge></span>
                    {f.required && <span className="ml-1"><Badge tone="yellow">必須</Badge></span>}
                    {f.type === 'formula' && f.formulaExpr && (
                      <code className="ml-2 rounded bg-fu-sunken px-1.5 py-0.5 font-mono text-[11px] text-fu-body">{f.formulaExpr}</code>
                    )}
                  </div>
                  <Button size="sm" variant="outline" aria-label={`${f.label}を削除`} disabled={busy === `delf:${f.id}`} onClick={() => void deleteField(f)}>
                    <Trash2 className="size-3.5" />削除
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
