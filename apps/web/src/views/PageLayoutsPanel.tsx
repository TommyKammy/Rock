import { LayoutGrid, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Stale, inputClass, selectClass } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';
import type { CustomObjectDef } from './CustomObjectsAdminPanel';

export type LayoutSection = {
  id: string;
  title: string;
  columns: 1 | 2;
  fields: string[];
};

export type PageLayout = {
  id: string;
  objectKey: string;
  name: string;
  sections: LayoutSection[];
  isDefault: boolean;
  revision: number;
};

const STD_OBJECTS = [
  ['deal', '商談 (deal)'],
  ['account', '取引先 (account)'],
  ['contact', '担当者 (contact)'],
  ['lead', 'リード (lead)'],
  ['case', 'ケース (case)'],
  ['contract', '契約 (contract)'],
] as const;

export function PageLayoutsPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data: customObjs } = useData<{ items: CustomObjectDef[] }>('/custom-objects', { pollMs: null });
  const options = [
    ...STD_OBJECTS.map(([v, label]) => ({ value: v, label })),
    ...(customObjs?.items ?? []).map((o) => ({ value: `custom:${o.key}`, label: `${o.label} (custom:${o.key})` })),
  ];
  const [objectKey, setObjectKey] = useState('deal');
  const { data: layoutRes, error, reload } = useData<{ items: PageLayout[] }>(`/page-layouts?objectKey=${encodeURIComponent(objectKey)}`, { pollMs: null });
  const current = layoutRes?.items?.find((it) => it.objectKey === objectKey) ?? null;
  const ready = Boolean(layoutRes) && !error && (layoutRes?.items?.length === 0 || Boolean(current));

  const [name, setName] = useState('デフォルト');
  const [sections, setSections] = useState<Array<{ id: string; title: string; columns: 1 | 2; fieldsText: string }>>([{ id: 'main', title: '基本情報', columns: 2, fieldsText: '' }]);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (!ready) return;
    if (current) {
      setName(current.name);
      setSections(current.sections.map((s) => ({ id: s.id, title: s.title, columns: s.columns, fieldsText: s.fields.join(',') })));
    } else {
      setName('デフォルト');
      setSections([{ id: 'main', title: '基本情報', columns: 2, fieldsText: '' }]);
    }
  }, [objectKey, ready, current?.id, current?.revision]);

  const addSection = () => {
    setSections((prev) => {
      const existing = new Set(prev.map((s) => s.id.trim()));
      let n = 2;
      while (existing.has(`section_${n}`)) n += 1;
      return [...prev, { id: `section_${n}`, title: `セクション ${n}`, columns: 2, fieldsText: '' }];
    });
  };

  const updateSection = (i: number, patch: Partial<{ id: string; title: string; columns: 1 | 2; fieldsText: string }>) => {
    setSections((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy('save');
    try {
      const normalizedSections: LayoutSection[] = sections.map((s) => ({
        id: s.id.trim(),
        title: s.title.trim(),
        columns: s.columns,
        fields: s.fieldsText.split(',').map((x) => x.trim()).filter(Boolean),
      }));
      await api<PageLayout>('PUT', `/page-layouts/${encodeURIComponent(objectKey)}`, {
        name: name.trim() || 'デフォルト',
        sections: normalizedSections,
        ...(current ? { expectedRevision: current.revision } : {}),
      });
      reload();
      say('ページレイアウトを保存しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const reset = async () => {
    if (!current || !window.confirm('カスタムレイアウトを削除し既定へ戻しますか？')) return;
    setBusy('reset');
    try {
      await api('DELETE', `/page-layouts/${encodeURIComponent(objectKey)}`);
      reload();
      say('既定レイアウトへ戻しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={LayoutGrid}
        title="ページレイアウト"
        description="標準オブジェクトおよびカスタムオブジェクトのセクション構成（1〜2 列・表示項目順）を設定します。カスタムオブジェクト画面に即時反映されます。"
      />
      <SettingsBody>
        <Stale error={error} />
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <label className="text-xs text-fu-muted">
            対象オブジェクト
            <select aria-label="対象オブジェクト" value={objectKey} onChange={(e) => setObjectKey(e.target.value)} className={cn(selectClass, 'ml-2')}>
              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          {current && <Badge tone="blue">rev {current.revision}</Badge>}
        </div>

        <form onSubmit={(e) => void save(e)} className="space-y-3">
          <label className="block text-xs text-fu-muted">
            レイアウト名
            <input aria-label="レイアウト名" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className={cn(inputClass, 'mt-1 max-w-sm')} />
          </label>

          {sections.map((sec, idx) => (
            <div key={idx} className="grid gap-2 rounded-fu-md border border-fu-line bg-fu-surface p-3 sm:grid-cols-3">
              <label className="text-xs text-fu-muted">
                セクション ID
                <input aria-label={`セクションID ${idx + 1}`} value={sec.id} onChange={(e) => updateSection(idx, { id: e.target.value })} required className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
              </label>
              <label className="text-xs text-fu-muted">
                セクション名
                <input aria-label={`セクション名 ${idx + 1}`} value={sec.title} onChange={(e) => updateSection(idx, { title: e.target.value })} required className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted">
                列数
                <select aria-label={`列数 ${idx + 1}`} value={sec.columns} onChange={(e) => updateSection(idx, { columns: e.target.value === '1' ? 1 : 2 })} className={cn(selectClass, 'mt-1 w-full')}>
                  <option value={1}>1 列</option>
                  <option value={2}>2 列</option>
                </select>
              </label>
              <label className="text-xs text-fu-muted sm:col-span-3">
                表示項目キー（カンマ区切り、例: budget,spent,remaining）
                <input
                  aria-label={`表示項目 ${idx + 1}`}
                  value={sec.fieldsText}
                  onChange={(e) => updateSection(idx, { fieldsText: e.target.value })}
                  className={cn(inputClass, 'mt-1 w-full font-mono text-xs')}
                />
              </label>
              {sections.length > 1 && (
                <div className="sm:col-span-3 flex justify-end">
                  <Button type="button" size="sm" variant="outline" onClick={() => setSections((prev) => prev.filter((_, i) => i !== idx))}>
                    <Trash2 className="size-3.5" />セクション削除
                  </Button>
                </div>
              )}
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={addSection}>
              <Plus className="size-3.5" />セクションを追加
            </Button>
            <Button type="submit" variant="primary" disabled={busy !== '' || !ready}>レイアウトを保存</Button>
            {current && (
              <Button type="button" variant="outline" disabled={busy !== ''} onClick={() => void reset()}>
                <RotateCcw className="size-3.5" />既定へ戻す
              </Button>
            )}
          </div>
        </form>
      </SettingsBody>
    </section>
  );
}
