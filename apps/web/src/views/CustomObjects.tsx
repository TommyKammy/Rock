import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useMemo, useRef, useState } from 'react';
import type { ViewProps } from '@/App';
import { api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import type { CustomObjectDef, CustomObjectField } from './CustomObjectsAdminPanel';
import type { PageLayout } from './PageLayoutsPanel';

type CustomRecord = {
  id: string;
  objectDefId: string;
  name: string;
  ownerId: string;
  ownerName: string | null;
  values: Record<string, unknown>;
  computed: Record<string, number | string | boolean | null>;
  computedErrors: Record<string, string>;
  version: number;
  updatedAt: string;
};

type AccountOpt = { id: string; name: string };
type DealOpt = { id: string; name: string };

const PAGE_SIZE = 50;

export function CustomObjects({ say }: ViewProps) {
  const { data: objsData, error: objsError } = useData<{ items: CustomObjectDef[] }>('/custom-objects', { pollMs: null });
  const objects = objsData?.items ?? [];
  const [selectedKey, setSelectedKey] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const activeKey = objects.some((o) => o.key === selectedKey) ? selectedKey : objects[0]?.key ?? '';

  const recordsPath = useMemo(() => {
    if (!activeKey) return '/custom-objects';
    const params = new URLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    if (offset > 0) {
      params.set('limit', String(PAGE_SIZE));
      params.set('offset', String(offset));
    }
    const qs = params.toString();
    return `/custom-objects/${encodeURIComponent(activeKey)}/records${qs ? `?${qs}` : ''}`;
  }, [activeKey, searchQuery, offset]);

  const { data: recData, error: recError, reload } = useData<{ object: CustomObjectDef; items: CustomRecord[]; hasMore?: boolean; offset?: number; limit?: number }>(
    recordsPath,
    { pollMs: null },
  );
  const { data: layoutData } = useData<{ items: PageLayout[] }>(
    activeKey ? `/page-layouts?objectKey=${encodeURIComponent(`custom:${activeKey}`)}` : '/page-layouts',
    { pollMs: null },
  );
  const { data: accounts } = useData<AccountOpt[]>('/accounts', { pollMs: null });
  const { data: deals } = useData<DealOpt[]>('/deals', { pollMs: null });

  const activeObj = activeKey ? (recData?.object ?? objects.find((o) => o.key === activeKey) ?? null) : null;
  const records = activeKey ? (recData?.items ?? []) : [];
  const layout = activeKey ? (layoutData?.items?.[0] ?? null) : null;

  const [name, setName] = useState('');
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  const inputFields = useMemo(
    () => (activeObj?.fields ?? []).filter((f) => f.active && f.type !== 'formula'),
    [activeObj],
  );
  const formulaFields = useMemo(
    () => (activeObj?.fields ?? []).filter((f) => f.active && f.type === 'formula'),
    [activeObj],
  );

  const orderedSections = useMemo(() => {
    const byKey = new Map(inputFields.map((f) => [f.key, f]));
    if (!layout || layout.sections.length === 0) {
      return [{ id: 'default', title: '項目', columns: 2 as const, fields: inputFields }];
    }
    const used = new Set<string>();
    const out = layout.sections.map((s) => {
      const fs = s.fields.map((k) => byKey.get(k)).filter((f): f is CustomObjectField => Boolean(f));
      for (const f of fs) used.add(f.key);
      return { id: s.id, title: s.title, columns: s.columns, fields: fs };
    }).filter((s) => s.fields.length > 0);
    const rest = inputFields.filter((f) => !used.has(f.key));
    if (rest.length > 0) out.push({ id: 'other', title: 'その他', columns: 2 as const, fields: rest });
    return out;
  }, [layout, inputFields]);

  const accountNames = useMemo(() => new Map((accounts ?? []).map((a) => [a.id, a.name])), [accounts]);
  const dealNames = useMemo(() => new Map((deals ?? []).map((d) => [d.id, d.name])), [deals]);

  const formatFieldValue = (f: CustomObjectField, raw: unknown): string => {
    if (raw === undefined || raw === null || raw === '') return '—';
    if (f.type === 'boolean') return raw === true ? 'はい' : raw === false ? 'いいえ' : '—';
    if (f.type === 'lookup_account') return accountNames.get(String(raw)) ?? String(raw);
    if (f.type === 'lookup_deal') return dealNames.get(String(raw)) ?? '—';
    return String(raw);
  };

  const setVal = (key: string, v: string) => setVals((prev) => ({ ...prev, [key]: v }));

  const createRecord = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeObj) return;
    const submittedKey = activeObj.key;
    setBusy('create');
    try {
      const values: Record<string, unknown> = {};
      for (const f of inputFields) {
        const raw = (vals[f.key] ?? '').trim();
        if (raw === '') continue;
        if (f.type === 'number' || f.type === 'integer') values[f.key] = Number(raw);
        else if (f.type === 'boolean') values[f.key] = raw === 'true';
        else values[f.key] = raw;
      }
      await api<CustomRecord>('POST', `/custom-objects/${submittedKey}/records`, {
        name: name.trim(),
        values,
      });
      if (activeKeyRef.current === submittedKey) {
        setName('');
        setVals({});
      }
      reload();
      say('レコードを作成しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const archiveRecord = async (r: CustomRecord) => {
    if (!activeObj || !window.confirm(`「${r.name}」をアーカイブしますか？`)) return;
    setBusy(`arch:${r.id}`);
    try {
      await api('POST', `/custom-objects/${activeObj.key}/records/${r.id}/archive`, { version: r.version });
      reload();
      say('レコードをアーカイブしました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const renderFieldInput = (f: CustomObjectField) => {
    const v = vals[f.key] ?? '';
    if (f.type === 'boolean') {
      return (
        <select aria-label={f.label} value={v} required={f.required} onChange={(e) => setVal(f.key, e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
          <option value="">未設定</option>
          <option value="true">はい</option>
          <option value="false">いいえ</option>
        </select>
      );
    }
    if (f.type === 'select') {
      return (
        <select aria-label={f.label} value={v} required={f.required} onChange={(e) => setVal(f.key, e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
          <option value="">選択してください</option>
          {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      );
    }
    if (f.type === 'lookup_account') {
      return (
        <select aria-label={f.label} value={v} required={f.required} onChange={(e) => setVal(f.key, e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
          <option value="">未選択</option>
          {(accounts ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      );
    }
    if (f.type === 'lookup_deal') {
      return (
        <select aria-label={f.label} value={v} required={f.required} onChange={(e) => setVal(f.key, e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
          <option value="">未選択</option>
          {(deals ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      );
    }
    if (f.type === 'textarea') {
      return <textarea aria-label={f.label} value={v} required={f.required} onChange={(e) => setVal(f.key, e.target.value)} rows={3} className={cn(inputClass, 'mt-1 h-auto w-full py-2')} />;
    }
    const htmlType = f.type === 'date' ? 'date' : f.type === 'number' || f.type === 'integer' ? 'number' : 'text';
    return (
      <input
        aria-label={f.label}
        type={htmlType}
        step={f.type === 'integer' ? 1 : f.type === 'number' ? 'any' : undefined}
        required={f.required}
        value={v}
        onChange={(e) => setVal(f.key, e.target.value)}
        className={cn(inputClass, 'mt-1 w-full')}
      />
    );
  };

  if (!objsData && !objsError) return <Loading />;
  if (objects.length === 0) {
    return (
      <div>
        <Stale error={objsError} />
        <Empty>カスタムオブジェクトはまだ定義されていません。管理者は「設定・管理 → カスタムオブジェクト・数式」から追加できます。</Empty>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Stale error={objsError || recError} />
      <div className="flex flex-wrap items-center gap-2">
        {objects.map((o) => (
          <button
            key={o.id}
            type="button"
            onClick={() => { setSelectedKey(o.key); setName(''); setVals({}); setSearchInput(''); setSearchQuery(''); setOffset(0); }}
            className={cn(
              'rounded-full border px-3 py-1.5 text-xs font-medium',
              o.key === activeKey
                ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text'
                : 'border-fu-line-strong bg-fu-surface text-fu-body hover:bg-fu-hover',
            )}
          >
            {o.pluralLabel}
          </button>
        ))}
      </div>

      {activeObj && (
        <form onSubmit={(e) => void createRecord(e)} className="space-y-3 rounded-fu-lg border border-fu-line bg-fu-surface p-4 shadow-fu-card">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">{activeObj.label} を追加</h2>
            {layout && <Badge tone="plain">レイアウト: {layout.name}</Badge>}
          </div>
          <label className="block max-w-md text-xs text-fu-muted">
            レコード名（必須）
            <input aria-label="レコード名" value={name} onChange={(e) => setName(e.target.value)} required className={cn(inputClass, 'mt-1 w-full')} />
          </label>
          {orderedSections.map((sec) => (
            <fieldset key={sec.id} className="rounded-fu-md border border-fu-line bg-fu-sunken/40 p-3">
              <legend className="px-1 text-xs font-medium text-fu-body">{sec.title}</legend>
              <div className={cn('grid gap-3', sec.columns === 2 ? 'sm:grid-cols-2' : 'grid-cols-1')}>
                {sec.fields.map((f) => (
                  <label key={f.key} className="text-xs text-fu-muted">
                    {f.label}{f.required && '（必須）'}
                    {renderFieldInput(f)}
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          <div>
            <Button type="submit" variant="primary" disabled={busy === 'create'}>
              <Plus className="size-3.5" />登録する
            </Button>
          </div>
        </form>
      )}

      {activeObj && (
        <div className="space-y-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSearchQuery(searchInput.trim());
              setOffset(0);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              aria-label="レコード検索"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="レコード名で検索..."
              className={cn(inputClass, 'w-full max-w-xs')}
            />
            <Button type="submit" size="sm" variant="outline">検索</Button>
            {(searchQuery || searchInput) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => { setSearchInput(''); setSearchQuery(''); setOffset(0); }}
              >
                クリア
              </Button>
            )}
          </form>
          <div className={table.wrap}>
            <table className={table.table}>
              <thead className={table.head}>
                <tr>
                  <th className={table.th}>レコード名</th>
                  <th className={table.th}>担当者</th>
                  {inputFields.map((f) => <th key={f.key} className={table.th}>{f.label}</th>)}
                  {formulaFields.map((f) => <th key={f.key} className={table.th}>{f.label}（数式）</th>)}
                  <th className={table.th}>操作</th>
                </tr>
              </thead>
              <tbody>
                {records.length === 0 ? (
                  <tr><td className="px-4 py-6 text-center text-xs text-fu-muted" colSpan={3 + inputFields.length + formulaFields.length}>レコードがありません。</td></tr>
                ) : records.map((r) => (
                  <tr key={r.id} className={table.row}>
                    <td className={cn(table.td, 'font-medium text-fu-ink')}>{r.name}</td>
                    <td className={table.td}>{r.ownerName ?? '—'}</td>
                    {inputFields.map((f) => (
                      <td key={f.key} className={cn(table.td, 'text-xs text-fu-body')}>
                        {formatFieldValue(f, r.values?.[f.key])}
                      </td>
                    ))}
                    {formulaFields.map((f) => (
                      <td key={f.key} className={cn(table.td, 'font-mono text-xs')}>
                        {r.computedErrors?.[f.key] ? <Badge tone="red">{r.computedErrors[f.key]}</Badge> : String(r.computed?.[f.key] ?? '—')}
                      </td>
                    ))}
                    <td className={table.td}>
                      <Button size="sm" variant="outline" disabled={busy === `arch:${r.id}`} onClick={() => void archiveRecord(r)}>
                        <Trash2 className="size-3.5" />アーカイブ
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(offset > 0 || recData?.hasMore) && (
            <div className="flex items-center justify-between text-xs text-fu-muted">
              <span>{records.length === 0 ? '0 件' : `${offset + 1}〜${offset + records.length} 件を表示`}</span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}>
                  前へ
                </Button>
                <Button size="sm" variant="outline" disabled={!recData?.hasMore} onClick={() => setOffset((o) => o + PAGE_SIZE)}>
                  次へ
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
