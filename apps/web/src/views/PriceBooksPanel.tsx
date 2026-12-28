import { Tags } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { type PriceBook, type PriceBookDetail, type Product, api, useData } from '@/lib/api';
import { money } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, table } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

function diffRateLabel(basePrice: number, appliedPrice: number): string {
  if (basePrice <= 0) return '—';
  const pct = ((appliedPrice - basePrice) / basePrice) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export function PriceBooksPanel({ isAdmin, changed, say }: { isAdmin: boolean; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const formHeadingId = useId();
  const listHeadingId = useId();
  const books = useData<PriceBook[]>('/price-books?active=all');
  const products = useData<Product[]>('/products?active=all');

  const [editing, setEditing] = useState<PriceBook | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [active, setActive] = useState(true);
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PriceBookDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [entryPrices, setEntryPrices] = useState<Record<string, string>>({});
  const [entryActive, setEntryActive] = useState<Record<string, boolean>>({});
  const [entryError, setEntryError] = useState('');
  const [entryBusy, setEntryBusy] = useState(false);
  const detailReqSeqRef = useRef(0);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const resetForm = () => {
    setEditing(null);
    setCode('');
    setName('');
    setDescription('');
    setIsDefault(false);
    setActive(true);
    setFormError('');
  };

  const startEdit = (pb: PriceBook) => {
    setEditing(pb);
    setCode(pb.code);
    setName(pb.name);
    setDescription(pb.description);
    setIsDefault(pb.is_default);
    setActive(pb.active);
    setFormError('');
  };

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailReqSeqRef.current;
    setDetailLoading(true);
    try {
      const d = await api<PriceBookDetail>('GET', `/price-books/${id}`);
      if (seq !== detailReqSeqRef.current) return;
      setDetail(d);
      const next: Record<string, string> = {};
      const nextActive: Record<string, boolean> = {};
      for (const e of d.entries) {
        next[e.product_id] = String(e.unit_price);
        nextActive[e.product_id] = Boolean(e.active);
      }
      setEntryPrices(next);
      setEntryActive(nextActive);
      setEntryError('');
    } catch (e) {
      if (seq !== detailReqSeqRef.current) return;
      setEntryError((e as Error).message);
    } finally {
      if (seq === detailReqSeqRef.current) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    detailReqSeqRef.current += 1;
    setDetail(null);
    setEntryPrices({});
    setEntryActive({});
    setEntryError('');
    if (selectedId) {
      void loadDetail(selectedId);
    } else {
      setDetailLoading(false);
    }
  }, [selectedId, loadDetail]);

  const submitBook = async (e: FormEvent) => {
    e.preventDefault();
    if (!code.trim() || !name.trim()) {
      setFormError('価格表コードと価格表名を入力してください。');
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      if (editing) {
        const editedStartVersion = editing.version;
        const updated = await api<PriceBook>('PATCH', `/price-books/${editing.id}`, {
          version: editedStartVersion,
          code: code.trim(),
          name: name.trim(),
          description: description.trim(),
          isDefault,
          active,
        });
        setDetail((cur) => {
          if (!cur) return cur;
          if (cur.id === updated.id) {
            return {
              ...cur,
              code: updated.code,
              name: updated.name,
              description: updated.description,
              is_default: updated.is_default,
              active: updated.active,
              version: cur.version === editedStartVersion ? updated.version : cur.version,
              updated_at: updated.updated_at,
            };
          }
          if (updated.is_default && updated.active && cur.is_default && cur.active) {
            return { ...cur, is_default: false };
          }
          return cur;
        });
        say(`価格表「${name.trim()}」を更新しました。`);
      } else {
        const created = await api<PriceBook>('POST', '/price-books', {
          code: code.trim(),
          name: name.trim(),
          description: description.trim(),
          isDefault,
          active,
        });
        if (created.is_default && created.active) {
          setDetail((cur) => (cur && cur.id !== created.id && cur.is_default && cur.active
            ? { ...cur, is_default: false }
            : cur));
        }
        setSelectedId(created.id);
        say(`価格表「${name.trim()}」を作成しました。`);
      }
      resetForm();
      books.reload();
      changed();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveEntries = async () => {
    if (!detail || detail.id !== selectedId || detailLoading || !products.data) return;
    const targetId = detail.id;
    const targetName = detail.name;
    const targetVersion = detail.version;
    const payload: Array<{ productId: string; unitPrice: number; active: boolean }> = [];
    for (const p of products.data) {
      const raw = (entryPrices[p.id] ?? '').trim();
      if (raw === '') continue;
      const num = Number(raw);
      if (!Number.isSafeInteger(num) || num < 0 || num > 1_000_000_000_000) {
        setEntryError(`商品「${p.name}」の適用単価は0〜1兆円の整数で入力してください。`);
        return;
      }
      payload.push({ productId: p.id, unitPrice: num, active: entryActive[p.id] ?? true });
    }
    setEntryBusy(true);
    setEntryError('');
    try {
      await api('PUT', `/price-books/${targetId}/entries`, { version: targetVersion, entries: payload });
      if (selectedIdRef.current === targetId) {
        await loadDetail(targetId);
      }
      books.reload();
      changed();
      say(`価格表「${targetName}」の適用単価を保存しました。`);
    } catch (err) {
      if (selectedIdRef.current === targetId) {
        setEntryError((err as Error).message);
      }
    } finally {
      setEntryBusy(false);
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Tags}
        title="価格表"
        description="取引形態・キャンペーン別の適用単価を管理します。価格表で安い単価を設定しても、値引き承認は常に基準定価（製品マスタの定価）との差および粗利率下限の両方で判定されるため、承認を回避できません。"
      />
      <SettingsBody>
        <Stale error={books.error} />
        {!isAdmin && (
          <p className="mb-4 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs text-fu-muted">
            価格表の追加・編集・明細設定は部長（管理者）のみ実行できます。現在は閲覧モードです。
          </p>
        )}

        {isAdmin && (
          <form aria-labelledby={formHeadingId} onSubmit={(e) => void submitBook(e)} className="mb-6 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 id={formHeadingId} className="text-sm font-medium">{editing ? `価格表を編集：${editing.code}` : '価格表を追加'}</h3>
              {editing && <Button type="button" size="sm" variant="outline" onClick={resetForm}>キャンセル</Button>}
            </div>
            {formError && <p role="alert" className="mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{formError}</p>}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="text-xs text-fu-muted">価格表コード（必須）<input required maxLength={40} value={code} onChange={(e) => setCode(e.target.value)} placeholder="例：PARTNER-2027" className={cn(inputClass, 'mt-1 w-full')} /></label>
              <label className="text-xs text-fu-muted lg:col-span-2">価格表名（必須）<input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="例：パートナー向け特別価格表" className={cn(inputClass, 'mt-1 w-full')} /></label>
              <div className="flex flex-wrap items-end gap-4 pb-2 text-xs text-fu-body">
                <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />既定</label>
                <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />有効</label>
              </div>
              <label className="text-xs text-fu-muted sm:col-span-2 lg:col-span-4">説明（任意）<input maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="適用対象や有効期間など" className={cn(inputClass, 'mt-1 w-full')} /></label>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              {editing && <Button type="button" size="sm" variant="outline" onClick={resetForm}>キャンセル</Button>}
              <Button type="submit" size="sm" variant="primary" disabled={busy}>{busy ? '保存中…' : editing ? '変更を保存' : '価格表を登録'}</Button>
            </div>
          </form>
        )}

        <h3 id={listHeadingId} className="mb-2 text-sm font-medium">登録済み価格表</h3>
        {!books.data ? (
          <Loading error={books.error} />
        ) : books.data.length === 0 ? (
          <Empty>登録済みの価格表はありません。</Empty>
        ) : (
          <div tabIndex={0} role="region" aria-labelledby={listHeadingId} className={table.wrap}>
            <table className={cn(table.table, 'min-w-[680px]')}>
              <caption className="sr-only">価格表一覧</caption>
              <thead>
                <tr className={table.head}>
                  <th scope="col" className={table.th}>コード</th>
                  <th scope="col" className={table.th}>価格表名</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>登録品目数</th>
                  <th scope="col" className={table.th}>状態</th>
                  <th scope="col" className={cn(table.th, 'text-right')}>操作</th>
                </tr>
              </thead>
              <tbody>
                {books.data.map((pb) => (
                  <tr key={pb.id} className={cn(table.row, selectedId === pb.id && 'bg-fu-accent-soft/40')}>
                    <td className={cn(table.td, 'font-mono text-xs')}>{pb.code}</td>
                    <td className={table.td}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{pb.name}</span>
                        {pb.is_default && <Badge tone="blue">既定</Badge>}
                      </div>
                      {pb.description && <p className="mt-0.5 text-xs text-fu-muted">{pb.description}</p>}
                    </td>
                    <td className={cn(table.td, 'text-right tabular-nums')}>{pb.entry_count}品目</td>
                    <td className={table.td}><Badge tone={pb.active ? 'green' : 'plain'}>{pb.active ? '有効' : '無効'}</Badge></td>
                    <td className={cn(table.td, 'text-right whitespace-nowrap')}>
                      <div className="flex justify-end gap-1">
                        <Button type="button" size="sm" variant={selectedId === pb.id ? 'primary' : 'outline'} onClick={() => setSelectedId(pb.id === selectedId ? null : pb.id)}>
                          {selectedId === pb.id ? '閉じる' : '単価を設定・確認'}
                        </Button>
                        {isAdmin && <Button type="button" size="sm" onClick={() => startEdit(pb)}>編集</Button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {selectedId && detailLoading && !detail && (
          <div className="mt-6 rounded-fu-md border border-fu-line bg-fu-surface p-4">
            <Loading error={entryError} />
          </div>
        )}

        {detail && products.data && (
          <div className="mt-6 rounded-fu-md border border-fu-line bg-fu-surface p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-medium">{detail.name}（{detail.code}）— 製品別適用単価</h4>
                <p className="mt-0.5 text-xs text-fu-muted">空欄の製品は基準定価がそのまま適用されます。承認は常に基準定価との差・粗利率で判定されます。</p>
              </div>
              {isAdmin && (
                <Button type="button" size="sm" variant="primary" disabled={entryBusy || detailLoading || detail.id !== selectedId} onClick={() => void saveEntries()}>
                  {entryBusy ? '保存中…' : '適用単価を保存'}
                </Button>
              )}
            </div>
            {entryError && <p role="alert" className="mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{entryError}</p>}
            <div className={table.wrap}>
              <table className={cn(table.table, 'min-w-[700px]')}>
                <thead>
                  <tr className={table.head}>
                    <th className={table.th}>商品コード</th>
                    <th className={table.th}>商品名</th>
                    <th className={cn(table.th, 'text-right')}>基準定価</th>
                    <th className={cn(table.th, 'text-right')}>原価</th>
                    <th className={cn(table.th, 'text-right')}>適用単価（円）</th>
                    <th className={cn(table.th, 'text-right')}>基準定価比</th>
                  </tr>
                </thead>
                <tbody>
                  {products.data.map((p) => {
                    const rawVal = entryPrices[p.id] ?? '';
                    const parsed = rawVal.trim() !== '' && /^\d+$/.test(rawVal.trim()) ? Number(rawVal.trim()) : null;
                    return (
                      <tr key={p.id} className={table.row}>
                        <td className={cn(table.td, 'font-mono text-xs')}>{p.code}</td>
                        <td className={table.td}>{p.name}{!p.active && <span className="ml-1.5"><Badge tone="plain">無効</Badge></span>}</td>
                        <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(p.unit_price)}</td>
                        <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap text-xs text-fu-muted')}>{p.cost_price !== undefined ? money(p.cost_price) : '—'}</td>
                        <td className={cn(table.td, 'text-right')}>
                          <div className="flex items-center justify-end gap-1.5">
                            {entryActive[p.id] === false && rawVal.trim() !== '' && <Badge tone="plain">無効</Badge>}
                            <input
                              type="number"
                              min={0}
                              max={1_000_000_000_000}
                              step={1}
                              disabled={!isAdmin}
                              value={rawVal}
                              placeholder={String(p.unit_price)}
                              onChange={(e) => setEntryPrices((cur) => ({ ...cur, [p.id]: e.target.value }))}
                              aria-label={`${p.name}の適用単価`}
                              className={cn(inputClass, 'w-36 text-right tabular-nums')}
                            />
                          </div>
                        </td>
                        <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap text-xs')}>
                          {parsed !== null ? diffRateLabel(p.unit_price, parsed) : '0.0%'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
