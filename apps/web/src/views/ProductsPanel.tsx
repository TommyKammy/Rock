import { Package } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { type BillingCycle, type Product, type ProductPriceWarning, api, useData } from '@/lib/api';
import { money } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type DraftProduct = {
  code: string;
  name: string;
  category: string;
  unit: string;
  unitPrice: string;
  minUnitPrice: string;
  costPrice: string;
  defaultTaxRate: '0' | '8' | '10';
  billingCycle: BillingCycle;
  description: string;
  active: boolean;
};

const EMPTY_DRAFT: DraftProduct = {
  code: '',
  name: '',
  category: '',
  unit: '式',
  unitPrice: '0',
  minUnitPrice: '',
  costPrice: '0',
  defaultTaxRate: '10',
  billingCycle: 'one_time',
  description: '',
  active: true,
};

const BILLING_CYCLE_LABEL: Record<BillingCycle, string> = {
  one_time: '買い切り',
  monthly: '月額',
  annual: '年額',
};

function taxRatePercentLabel(bp: number | undefined): string {
  const pct = Math.round((bp ?? 0) / 100);
  return `${pct}%`;
}

function bpToTaxRate(bp: number | undefined): '0' | '8' | '10' {
  if (bp === 1000) return '10';
  if (bp === 800) return '8';
  return '0';
}

export function ProductsPanel({ isAdmin, changed, say }: { isAdmin: boolean; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const headingId = useId();
  const formHeadingId = useId();
  const { data, error, reload } = useData<Product[]>('/products?active=all');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [minPriceFilter, setMinPriceFilter] = useState<'all' | 'unset' | 'set'>('all');
  const [editing, setEditing] = useState<Product | null>(null);
  const [draft, setDraft] = useState<DraftProduct>(EMPTY_DRAFT);
  const [formError, setFormError] = useState('');
  const [saveWarnings, setSaveWarnings] = useState<ProductPriceWarning[]>([]);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setFormError('');
  };

  const startEdit = (p: Product) => {
    setEditing(p);
    setDraft({
      code: p.code,
      name: p.name,
      category: p.category,
      unit: p.unit,
      unitPrice: String(p.unit_price),
      minUnitPrice: p.min_unit_price === null || p.min_unit_price === undefined ? '' : String(p.min_unit_price),
      costPrice: String(p.cost_price ?? 0),
      defaultTaxRate: bpToTaxRate(p.default_tax_rate_bp),
      billingCycle: p.billing_cycle ?? 'one_time',
      description: p.description,
      active: p.active,
    });
    setFormError('');
    setSaveWarnings([]);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const code = draft.code.trim();
    const name = draft.name.trim();
    const unitPrice = Number(draft.unitPrice);
    const costPrice = Number(draft.costPrice);
    const minPriceTrimmed = draft.minUnitPrice.trim();
    let minUnitPrice: number | null = null;
    if (minPriceTrimmed !== '') {
      const parsedMin = Number(minPriceTrimmed);
      if (!Number.isInteger(parsedMin) || parsedMin < 0 || parsedMin > 1_000_000_000_000) {
        setFormError('最低単価は0〜1兆円の整数（空欄で未設定）で入力してください。');
        return;
      }
      minUnitPrice = parsedMin;
    }
    if (!code || !name) {
      setFormError('商品コードと商品名を入力してください。');
      return;
    }
    if (!Number.isInteger(unitPrice) || unitPrice < 0 || unitPrice > 1_000_000_000_000) {
      setFormError('定価は0〜1兆円の整数で入力してください。');
      return;
    }
    if (!Number.isInteger(costPrice) || costPrice < 0 || costPrice > 1_000_000_000_000) {
      setFormError('原価は0〜1兆円の整数で入力してください。');
      return;
    }
    setBusy(true);
    setFormError('');
    setSaveWarnings([]);
    try {
      const payload = {
        code,
        name,
        category: draft.category.trim(),
        unit: draft.unit.trim() || '式',
        unitPrice,
        minUnitPrice,
        costPrice,
        defaultTaxRate: Number(draft.defaultTaxRate),
        billingCycle: draft.billingCycle,
        description: draft.description.trim(),
        active: draft.active,
      };
      let saved: Product;
      if (editing) {
        saved = await api<Product>('PATCH', `/products/${editing.id}`, { ...payload, version: editing.version });
        say(`製品「${name}」を更新しました。`);
      } else {
        saved = await api<Product>('POST', '/products', payload);
        say(`製品「${name}」を登録しました。`);
      }
      setSaveWarnings(saved.warnings ?? []);
      reset();
      reload();
      changed();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (p: Product) => {
    setBusy(true);
    setFormError('');
    try {
      if (p.active) {
        if (!window.confirm(`製品「${p.name}」をアーカイブ（無効化）しますか？`)) {
          setBusy(false);
          return;
        }
        await api('POST', `/products/${p.id}/archive`, { version: p.version });
        say(`製品「${p.name}」をアーカイブしました。`);
      } else {
        await api('PATCH', `/products/${p.id}`, { version: p.version, active: true });
        say(`製品「${p.name}」を有効化しました。`);
      }
      if (editing?.id === p.id) reset();
      reload();
      changed();
    } catch (err) {
      setFormError((err as Error).message);
      say((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const q = search.trim().toLowerCase();
  const rows = (data ?? []).filter((p) => {
    if (statusFilter === 'active' && !p.active) return false;
    if (statusFilter === 'inactive' && p.active) return false;
    if (minPriceFilter === 'unset' && p.min_unit_price !== null && p.min_unit_price !== undefined) return false;
    if (minPriceFilter === 'set' && (p.min_unit_price === null || p.min_unit_price === undefined)) return false;
    if (!q) return true;
    return `${p.code} ${p.name} ${p.category} ${p.description}`.toLowerCase().includes(q);
  });

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Package}
        title="製品マスタ"
        description="見積明細で選択できる商品・サービスと定価・既定消費税率を管理します。新規作成時の既定税率は 10% です。見積明細で商品を選ぶと既定税率が自動反映されます（明細ごとの上書きも可能）。"
      />
      <SettingsBody>
        <Stale error={error} />
        {!isAdmin && (
          <p className="mb-4 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs text-fu-muted">
            製品マスタの追加・編集・アーカイブは部長（管理者）のみ実行できます。現在は閲覧モードです。
          </p>
        )}
        {saveWarnings.length > 0 && (
          <div role="status" className="mb-4 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
            <ul className="list-disc space-y-0.5 pl-4">
              {saveWarnings.map((w) => <li key={w.code}>{w.message}</li>)}
            </ul>
          </div>
        )}
        {formError && !isAdmin && (
          <p role="alert" className="mb-4 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{formError}</p>
        )}

        {isAdmin && (
          <form
            aria-labelledby={formHeadingId}
            onSubmit={(e) => void submit(e)}
            className="mb-6 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 id={formHeadingId} className="text-sm font-medium">{editing ? `製品を編集：${editing.code}` : '製品を追加'}</h3>
              {editing && (
                <Button type="button" size="sm" variant="outline" onClick={reset}>編集をキャンセル</Button>
              )}
            </div>
            {formError && (
              <p role="alert" className="mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{formError}</p>
            )}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="text-xs text-fu-muted">
                商品コード（必須）
                <input type="text" required maxLength={40} value={draft.code} onChange={(e) => setDraft((d) => ({ ...d, code: e.target.value }))} placeholder="例：PRD-001" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted lg:col-span-2">
                商品名（必須）
                <input type="text" required maxLength={120} value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="例：スタンダードプラン年額" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted">
                カテゴリ
                <input type="text" maxLength={40} value={draft.category} onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value }))} placeholder="例：ライセンス" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted">
                定価（円・税抜）
                <input type="number" required min={0} max={1_000_000_000_000} step={1} value={draft.unitPrice} onChange={(e) => setDraft((d) => ({ ...d, unitPrice: e.target.value }))} className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <label className="text-xs text-fu-muted">
                最低単価（円・空欄で未設定）
                <input type="number" min={0} max={1_000_000_000_000} step={1} value={draft.minUnitPrice} onChange={(e) => setDraft((d) => ({ ...d, minUnitPrice: e.target.value }))} placeholder="未設定" className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <label className="text-xs text-fu-muted">
                原価（円・営業非表示）
                <input type="number" required min={0} max={1_000_000_000_000} step={1} value={draft.costPrice} onChange={(e) => setDraft((d) => ({ ...d, costPrice: e.target.value }))} className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <label className="text-xs text-fu-muted">
                既定税率
                <select value={draft.defaultTaxRate} onChange={(e) => setDraft((d) => ({ ...d, defaultTaxRate: e.target.value as '0' | '8' | '10' }))} className={cn(inputClass, 'mt-1 w-full')}>
                  <option value="10">10%（標準税率）</option>
                  <option value="8">8%（軽減税率）</option>
                  <option value="0">0%（非課税・免税）</option>
                </select>
              </label>
              <label className="text-xs text-fu-muted">
                課金周期
                <select value={draft.billingCycle} onChange={(e) => setDraft((d) => ({ ...d, billingCycle: e.target.value as BillingCycle }))} className={cn(inputClass, 'mt-1 w-full')}>
                  <option value="one_time">買い切り</option>
                  <option value="monthly">月額</option>
                  <option value="annual">年額</option>
                </select>
              </label>
              <label className="text-xs text-fu-muted">
                単位
                <input type="text" maxLength={20} value={draft.unit} onChange={(e) => setDraft((d) => ({ ...d, unit: e.target.value }))} placeholder="式" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="flex items-end pb-2 text-xs text-fu-body">
                <span className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={draft.active} onChange={(e) => setDraft((d) => ({ ...d, active: e.target.checked }))} />
                  見積で選択可能（有効）
                </span>
              </label>
              <label className="text-xs text-fu-muted sm:col-span-2 lg:col-span-4">
                説明（任意）
                <input type="text" maxLength={1000} value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} placeholder="製品の仕様や前提条件など" className={cn(inputClass, 'mt-1 w-full')} />
              </label>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              {editing && <Button type="button" size="sm" variant="outline" onClick={reset}>キャンセル</Button>}
              <Button type="submit" size="sm" variant="primary" disabled={busy}>{busy ? '保存中…' : editing ? '変更を保存' : '製品を登録'}</Button>
            </div>
          </form>
        )}

        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 id={headingId} className="text-sm font-medium">登録済み製品（{rows.length}件）</h3>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              aria-label="製品を検索"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="コード・商品名・カテゴリ"
              className={cn(inputClass, 'w-56')}
            />
            <select
              aria-label="最低単価で絞り込み"
              value={minPriceFilter}
              onChange={(e) => setMinPriceFilter(e.target.value as 'all' | 'unset' | 'set')}
              className={selectClass}
            >
              <option value="all">最低単価：すべて</option>
              <option value="unset">最低単価：未設定のみ</option>
              <option value="set">最低単価：設定済みのみ</option>
            </select>
            <select
              aria-label="状態で絞り込み"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')}
              className={selectClass}
            >
              <option value="all">すべて</option>
              <option value="active">有効のみ</option>
              <option value="inactive">アーカイブ済みのみ</option>
            </select>
          </div>
        </div>

        {!data ? (
          <Loading error={error} />
        ) : rows.length === 0 ? (
          <Empty>条件に一致する製品はありません。</Empty>
        ) : (
          <div tabIndex={0} role="region" aria-labelledby={headingId} className={table.wrap}>
            <table className={cn(table.table, 'min-w-[780px]')}>
              <caption className="sr-only">製品マスタ一覧</caption>
              <thead>
                <tr className={table.head}>
                  <th scope="col" className={table.th}>商品コード</th>
                  <th scope="col" className={table.th}>商品名・説明</th>
                  <th scope="col" className={table.th}>カテゴリ</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>定価（税抜）</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>最低単価</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>原価</th>
                  <th scope="col" className={table.th}>課金周期</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>既定税率</th>
                  <th scope="col" className={table.th}>状態</th>
                  {isAdmin && <th scope="col" className={cn(table.th, 'text-right')}>操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id} className={table.row}>
                    <td className={cn(table.td, 'font-mono text-xs whitespace-nowrap')}>{p.code}</td>
                    <td className={table.td}>
                      <p className="font-medium">{p.name}</p>
                      {p.description && <p className="mt-0.5 text-xs text-fu-muted">{p.description}</p>}
                    </td>
                    <td className={cn(table.td, 'whitespace-nowrap text-xs text-fu-body')}>{p.category || '—'}</td>
                    <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>
                      {money(p.unit_price)}<span className="ml-1 text-xs text-fu-muted">/ {p.unit}</span>
                    </td>
                    <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap text-xs')}>
                      {p.min_unit_price !== null && p.min_unit_price !== undefined ? `¥${p.min_unit_price.toLocaleString('ja-JP')}` : <span className="text-fu-muted">未設定</span>}
                    </td>
                    <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap text-xs text-fu-body')}>
                      {p.cost_price !== undefined ? money(p.cost_price) : '—'}
                    </td>
                    <td className={cn(table.td, 'whitespace-nowrap text-xs')}>
                      <Badge tone="plain">{BILLING_CYCLE_LABEL[p.billing_cycle ?? 'one_time']}</Badge>
                    </td>
                    <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{taxRatePercentLabel(p.default_tax_rate_bp)}</td>
                    <td className={table.td}><Badge tone={p.active ? 'green' : 'plain'}>{p.active ? '有効' : 'アーカイブ'}</Badge></td>
                    {isAdmin && (
                      <td className={cn(table.td, 'text-right whitespace-nowrap')}>
                        <div className="flex justify-end gap-1">
                          <Button type="button" size="sm" disabled={busy} onClick={() => startEdit(p)}>編集</Button>
                          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void toggleActive(p)}>
                            {p.active ? 'アーカイブ' : '有効化'}
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
