import { BellRing, Plus, RefreshCw } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import {
  type Account, type AssetStatus, type BillingCycle, type Contract, type ContractDetail,
  type ContractStatus, type InstalledAsset, type Product, api, useData,
} from '@/lib/api';
import { money, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, Segments, Stale, formOk, inputClass, selectClass, table } from '@/ui/kit';

type QuoteOption = { id: string; quote_number: string; title: string; status: string; total: number; deal_name: string };

const CONTRACT_STATUS_META: Record<ContractStatus, { label: string; tone: 'plain' | 'blue' | 'green' | 'yellow' | 'red' }> = {
  draft: { label: '下書き', tone: 'plain' },
  active: { label: '有効', tone: 'green' },
  pending_renewal: { label: '更新待ち', tone: 'yellow' },
  renewed: { label: '更新済み', tone: 'blue' },
  expired: { label: '期限切れ', tone: 'red' },
  cancelled: { label: '解約・取消', tone: 'plain' },
};

const ASSET_STATUS_META: Record<AssetStatus, { label: string; tone: 'plain' | 'blue' | 'green' | 'yellow' | 'red' }> = {
  planned: { label: '導入予定', tone: 'blue' },
  active: { label: '稼働中', tone: 'green' },
  maintenance: { label: '保守中', tone: 'yellow' },
  retired: { label: '廃棄・停止', tone: 'plain' },
};

const BILLING_CYCLE_LABEL: Record<BillingCycle, string> = {
  one_time: '買い切り',
  monthly: '月額',
  annual: '年額',
};

function ContractBadge({ status }: { status: ContractStatus }) {
  const m = CONTRACT_STATUS_META[status] ?? { label: status, tone: 'plain' as const };
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

function AssetBadge({ status }: { status: AssetStatus }) {
  const m = ASSET_STATUS_META[status] ?? { label: status, tone: 'plain' as const };
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

function todayIso(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function oneYearLaterMinusOneDay(start: string): string {
  const d = new Date(`${start}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return start;
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function Contracts({ me, rev, changed, say }: ViewProps) {
  const [tab, setTab] = useState<'contracts' | 'assets'>('contracts');
  const [statusFilter, setStatusFilter] = useState('');
  const [expiringOnly, setExpiringOnly] = useState(false);
  const [assetStatusFilter, setAssetStatusFilter] = useState('');
  const [selectedContractId, setSelectedContractId] = useState<string | null>(null);
  const [creatingContract, setCreatingContract] = useState(false);
  const [editingAsset, setEditingAsset] = useState<InstalledAsset | 'new' | null>(null);
  const [runningAlerts, setRunningAlerts] = useState(false);
  const [localRev, setLocalRev] = useState(0);

  const qs = new URLSearchParams();
  if (statusFilter) qs.set('status', statusFilter);
  if (expiringOnly) qs.set('expiringWithinDays', '30');
  const contractsPath = `/contracts${qs.toString() ? `?${qs.toString()}` : ''}`;

  const aqs = new URLSearchParams();
  if (assetStatusFilter) aqs.set('status', assetStatusFilter);
  const assetsPath = `/assets${aqs.toString() ? `?${aqs.toString()}` : ''}`;

  const contracts = useData<Contract[]>(contractsPath);
  const assets = useData<InstalledAsset[]>(assetsPath);
  const accounts = useData<Account[]>('/accounts');

  const refresh = () => {
    setLocalRev((n) => n + 1);
    changed();
    contracts.reload();
    assets.reload();
  };

  useEffect(() => {
    if (rev || localRev) {
      contracts.reload();
      assets.reload();
    }
  }, [rev, localRev, contracts.reload, assets.reload]);

  const runRenewalAlerts = async () => {
    setRunningAlerts(true);
    try {
      const res = await api<{ transitioned: number; alertsSent: number; errors: number }>('POST', '/contracts/renewal-alerts/run', {});
      if (res.errors > 0) {
        say(`更新アラートの確認で一部エラーが発生しました（エラー ${res.errors}件 / 状態更新 ${res.transitioned}件 / 通知送信 ${res.alertsSent}件）。`, true);
      } else {
        say(`更新アラートを確認しました（状態更新 ${res.transitioned}件 / 通知送信 ${res.alertsSent}件）。`);
      }
      refresh();
    } catch (e) {
      say((e as Error).message, true);
    } finally {
      setRunningAlerts(false);
    }
  };

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Segments
          label="契約・導入資産"
          value={tab}
          onChange={setTab}
          options={[
            { id: 'contracts', label: `契約一覧（${contracts.data?.length ?? 0}）` },
            { id: 'assets', label: `導入資産（${assets.data?.length ?? 0}）` },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'contracts' ? (
            <>
              <select aria-label="契約ステータス" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={selectClass}>
                <option value="">すべての状態</option>
                {(Object.keys(CONTRACT_STATUS_META) as ContractStatus[]).map((st) => (
                  <option key={st} value={st}>{CONTRACT_STATUS_META[st].label}</option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1.5 rounded-fu-md border border-fu-line bg-fu-surface px-2.5 py-1.5 text-xs text-fu-body">
                <input type="checkbox" checked={expiringOnly} onChange={(e) => setExpiringOnly(e.target.checked)} />
                30日以内に期限到来
              </label>
              {me.isAdmin && (
                <Button disabled={runningAlerts} onClick={() => void runRenewalAlerts()}>
                  <BellRing />{runningAlerts ? '確認中…' : '更新アラート確認'}
                </Button>
              )}
              <Button variant="primary" onClick={() => setCreatingContract(true)}>
                <Plus />契約を登録
              </Button>
            </>
          ) : (
            <>
              <select aria-label="導入資産ステータス" value={assetStatusFilter} onChange={(e) => setAssetStatusFilter(e.target.value)} className={selectClass}>
                <option value="">すべての状態</option>
                {(Object.keys(ASSET_STATUS_META) as AssetStatus[]).map((st) => (
                  <option key={st} value={st}>{ASSET_STATUS_META[st].label}</option>
                ))}
              </select>
              <Button variant="primary" onClick={() => setEditingAsset('new')}>
                <Plus />導入資産を登録
              </Button>
            </>
          )}
        </div>
      </div>

      {tab === 'contracts' ? (
        <>
          <Stale error={contracts.error} />
          {!contracts.data ? (
            <Loading error={contracts.error} />
          ) : contracts.data.length === 0 ? (
            <Empty>該当する契約はありません。</Empty>
          ) : (
            <div tabIndex={0} role="region" aria-label="契約一覧" className={table.wrap}>
              <table className={cn(table.table, 'min-w-[820px]')}>
                <thead>
                  <tr className={table.head}>
                    <th scope="col" className={table.th}>契約番号</th>
                    <th scope="col" className={table.th}>契約名 / 取引先</th>
                    <th scope="col" className={table.th}>状態</th>
                    <th scope="col" className={table.th}>契約期間</th>
                    <th scope="col" className={table.th}>課金周期</th>
                    <th scope="col" className={cn(table.th, 'text-right')}>金額（税抜）</th>
                    <th scope="col" className={table.th}>担当</th>
                  </tr>
                </thead>
                <tbody>
                  {contracts.data.map((c) => (
                    <tr key={c.id} className={cn(table.row, 'cursor-pointer hover:bg-fu-hover')} onClick={() => setSelectedContractId(c.id)}>
                      <td className={cn(table.td, 'font-mono text-xs whitespace-nowrap')}>{c.contract_number}</td>
                      <td className={table.td}>
                        <div className="font-medium">{c.title}</div>
                        <div className="text-xs text-fu-muted">
                          {c.account_name ?? '—'}
                          {c.source_quote_number ? ` · 引用 ${c.source_quote_number} (版${c.source_quote_revision ?? 1})` : ''}
                        </div>
                      </td>
                      <td className={table.td}>
                        <div className="flex flex-wrap items-center gap-1">
                          <ContractBadge status={c.status} />
                          {c.auto_renew && <Badge tone="blue">自動更新</Badge>}
                        </div>
                      </td>
                      <td className={cn(table.td, 'text-xs whitespace-nowrap tabular-nums')}>{c.start_date} 〜 {c.end_date}</td>
                      <td className={cn(table.td, 'text-xs whitespace-nowrap')}>{BILLING_CYCLE_LABEL[c.billing_cycle] ?? c.billing_cycle}</td>
                      <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap font-medium')}>{money(c.total_amount)}</td>
                      <td className={cn(table.td, 'text-xs whitespace-nowrap')}>{c.owner_name ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <>
          <Stale error={assets.error} />
          {!assets.data ? (
            <Loading error={assets.error} />
          ) : assets.data.length === 0 ? (
            <Empty>該当する導入資産はありません。</Empty>
          ) : (
            <div tabIndex={0} role="region" aria-label="導入資産一覧" className={table.wrap}>
              <table className={cn(table.table, 'min-w-[820px]')}>
                <thead>
                  <tr className={table.head}>
                    <th scope="col" className={table.th}>資産コード</th>
                    <th scope="col" className={table.th}>導入資産名 / 取引先</th>
                    <th scope="col" className={table.th}>状態</th>
                    <th scope="col" className={table.th}>シリアル / 契約</th>
                    <th scope="col" className={cn(table.th, 'text-right')}>数量</th>
                    <th scope="col" className={table.th}>保守期限</th>
                    <th scope="col" className={table.th}>担当</th>
                  </tr>
                </thead>
                <tbody>
                  {assets.data.map((a) => (
                    <tr key={a.id} className={cn(table.row, 'cursor-pointer hover:bg-fu-hover')} onClick={() => setEditingAsset(a)}>
                      <td className={cn(table.td, 'font-mono text-xs whitespace-nowrap')}>{a.asset_code}</td>
                      <td className={table.td}>
                        <div className="font-medium">{a.name}</div>
                        <div className="text-xs text-fu-muted">{a.account_name ?? '—'}{a.product_code ? ` · ${a.product_code}` : ''}</div>
                      </td>
                      <td className={table.td}><AssetBadge status={a.status} /></td>
                      <td className={cn(table.td, 'text-xs')}>
                        <div>{a.serial_number || '—'}</div>
                        <div className="text-fu-muted">{a.contract_number ?? '契約未紐付'}</div>
                      </td>
                      <td className={cn(table.td, 'text-right tabular-nums')}>{a.quantity}</td>
                      <td className={cn(table.td, 'text-xs whitespace-nowrap tabular-nums')}>{a.warranty_end_date ?? '—'}</td>
                      <td className={cn(table.td, 'text-xs whitespace-nowrap')}>{a.owner_name ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {creatingContract && (
        <ContractCreateModal
          accounts={accounts.data ?? []}
          onClose={() => setCreatingContract(false)}
          onCreated={(id) => {
            setCreatingContract(false);
            say('契約を登録しました。');
            refresh();
            setSelectedContractId(id);
          }}
        />
      )}

      {selectedContractId && (
        <ContractDrawer
          id={selectedContractId}
          say={say}
          onClose={() => setSelectedContractId(null)}
          onChanged={refresh}
          onOpenRenewed={(newId) => {
            refresh();
            setSelectedContractId(newId);
          }}
        />
      )}

      {editingAsset && (
        <AssetModal
          asset={editingAsset === 'new' ? null : editingAsset}
          accounts={accounts.data ?? []}
          onClose={() => setEditingAsset(null)}
          onSaved={(msg) => {
            setEditingAsset(null);
            say(msg);
            refresh();
          }}
        />
      )}
    </>
  );
}

function ContractCreateModal({ accounts, onClose, onCreated }: { accounts: Account[]; onClose: () => void; onCreated: (id: string) => void }) {
  const quotes = useData<QuoteOption[]>('/quotes');
  const confirmedQuotes = (quotes.data ?? []).filter((q) => q.status === 'confirmed');
  const [mode, setMode] = useState<'quote' | 'manual'>('quote');
  const [fromQuoteId, setFromQuoteId] = useState('');
  const [createAssets, setCreateAssets] = useState(true);
  const [accountId, setAccountId] = useState('');
  const [title, setTitle] = useState('');
  const [startDate, setStartDate] = useState(todayIso());
  const [endDate, setEndDate] = useState(oneYearLaterMinusOneDay(todayIso()));
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('annual');
  const [totalAmount, setTotalAmount] = useState('0');
  const [autoRenew, setAutoRenew] = useState(false);
  const [renewalNoticeDays, setRenewalNoticeDays] = useState('30');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!formOk(e.currentTarget)) return;
    setBusy(true);
    setError('');
    try {
      const payload = mode === 'quote'
        ? {
            fromQuoteId,
            createAssets,
            ...(title.trim() ? { title: title.trim() } : {}),
            startDate,
            endDate,
            autoRenew,
            renewalNoticeDays: Number(renewalNoticeDays),
            notes,
          }
        : {
            accountId,
            title: title.trim(),
            startDate,
            endDate,
            billingCycle,
            totalAmount: Number(totalAmount),
            autoRenew,
            renewalNoticeDays: Number(renewalNoticeDays),
            notes,
          };
      const created = await api<ContractDetail>('POST', '/contracts', payload);
      onCreated(created.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label="契約を登録" onClose={onClose}>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <div className="flex items-center justify-between border-b border-fu-line px-5 py-4">
          <h2 className="text-base font-medium">契約を登録</h2>
          <CloseButton onClick={onClose} />
        </div>
        <div className="space-y-3 px-5 py-4">
          <Segments
            label="作成方法"
            value={mode}
            onChange={setMode}
            options={[
              { id: 'quote', label: '確定済み見積から作成' },
              { id: 'manual', label: '手動で作成' },
            ]}
          />
          {mode === 'quote' ? (
            <>
              <Field label="確定済み見積" error="確定済み見積を選択してください。">
                {(p) => (
                  <select {...p} required value={fromQuoteId} onChange={(e) => setFromQuoteId(e.target.value)} className={inputClass}>
                    <option value="">選択してください</option>
                    {confirmedQuotes.map((q) => (
                      <option key={q.id} value={q.id}>{q.quote_number} {q.title}（{q.deal_name}・{money(q.total)}）</option>
                    ))}
                  </select>
                )}
              </Field>
              <label className="inline-flex items-center gap-2 text-xs text-fu-body">
                <input type="checkbox" checked={createAssets} onChange={(e) => setCreateAssets(e.target.checked)} />
                製品明細から導入資産を自動登録する
              </label>
            </>
          ) : (
            <>
              <Field label="取引先" error="取引先を選択してください。">
                {(p) => (
                  <select {...p} required value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}>
                    <option value="">選択してください</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                )}
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="課金周期">
                  {(p) => (
                    <select {...p} value={billingCycle} onChange={(e) => setBillingCycle(e.target.value as BillingCycle)} className={inputClass}>
                      <option value="annual">年額</option>
                      <option value="monthly">月額</option>
                      <option value="one_time">買い切り</option>
                    </select>
                  )}
                </Field>
                <Field label="契約金額（税抜・円）">
                  {(p) => <input {...p} type="number" min={0} max={1_000_000_000_000} step={1} value={totalAmount} onChange={(e) => setTotalAmount(e.target.value)} className={inputClass} />}
                </Field>
              </div>
            </>
          )}
          <Field label={mode === 'quote' ? '契約名（空欄で見積名を使用）' : '契約名'}>
            {(p) => <input {...p} required={mode === 'manual'} maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} className={inputClass} />}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="契約開始日">{(p) => <input {...p} required type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={inputClass} />}</Field>
            <Field label="契約終了日">{(p) => <input {...p} required type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={inputClass} />}</Field>
          </div>
          <div className="grid grid-cols-2 items-end gap-3">
            <Field label="更新通知（終了日の何日前）">{(p) => <input {...p} type="number" min={1} max={365} step={1} value={renewalNoticeDays} onChange={(e) => setRenewalNoticeDays(e.target.value)} className={inputClass} />}</Field>
            <label className="inline-flex items-center gap-2 pb-2 text-xs text-fu-body">
              <input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} />
              自動更新契約
            </label>
          </div>
          <Field label="備考">{(p) => <textarea {...p} rows={2} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} />}</Field>
        </div>
        <FormFooter error={error} busy={busy} submit="登録する" onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ContractDrawer({ id, say, onClose, onChanged, onOpenRenewed }: { id: string; say: (m: string, bad?: boolean) => void; onClose: () => void; onChanged: () => void; onOpenRenewed: (newId: string) => void }) {
  const [detail, setDetail] = useState<ContractDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<ContractDetail>('GET', `/contracts/${id}`).then(setDetail, (e) => setError((e as Error).message));
  useEffect(() => { void load(); }, [id]);

  if (!detail) {
    return (
      <Modal drawer label="契約詳細" onClose={onClose}>
        <div className="p-5"><Loading error={error} /><div className="mt-3"><CloseButton onClick={onClose} /></div></div>
      </Modal>
    );
  }

  const updateStatus = async (status: ContractStatus) => {
    setBusy(true); setError('');
    try {
      const updated = await api<ContractDetail>('PATCH', `/contracts/${detail.id}`, { version: detail.version, status });
      setDetail(updated);
      onChanged();
      say(`ステータスを「${CONTRACT_STATUS_META[status].label}」に更新しました。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const renew = async () => {
    setBusy(true); setError('');
    try {
      const next = await api<ContractDetail>('POST', `/contracts/${detail.id}/renew`, { version: detail.version });
      say(`契約を更新しました（新契約: ${next.contract_number}）。`);
      onOpenRenewed(next.id);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const archive = async () => {
    setBusy(true); setError('');
    try {
      await api('POST', `/contracts/${detail.id}/archive`, { version: detail.version });
      say(`契約 ${detail.contract_number} をアーカイブしました。`);
      onChanged();
      onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal drawer label={`契約 ${detail.contract_number}`} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{detail.account_name ?? '—'}{detail.deal_name ? ` · ${detail.deal_name}` : ''}</p>
            <h2 className="text-lg leading-6 font-medium">{detail.contract_number} {detail.title}</h2>
            <div className="mt-2 flex flex-wrap gap-2">
              <ContractBadge status={detail.status} />
              {detail.auto_renew && <Badge tone="blue">自動更新</Badge>}
              <Badge tone="plain">{BILLING_CYCLE_LABEL[detail.billing_cycle] ?? detail.billing_cycle}</Badge>
            </div>
          </div>
          <CloseButton onClick={onClose} />
        </header>
        {error && <p role="alert" className="bg-fu-negative-soft px-5 py-2 text-xs text-fu-negative-text">{error}</p>}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <div><p className="text-xs text-fu-muted">契約期間</p><p className="tabular-nums">{detail.start_date} 〜 {detail.end_date}</p></div>
            <div><p className="text-xs text-fu-muted">契約金額（税抜）</p><p className="tabular-nums font-medium">{money(detail.total_amount)}</p></div>
            <div><p className="text-xs text-fu-muted">更新通知</p><p>終了 {detail.renewal_notice_days} 日前</p></div>
            <div><p className="text-xs text-fu-muted">担当 / 更新</p><p>{detail.owner_name ?? '—'} · {when(detail.updated_at)}</p></div>
            {detail.source_quote_number && (
              <div className="col-span-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs">
                <p className="font-medium">引用見積スナップショット：{detail.source_quote_number}（内容版 {detail.source_quote_revision ?? 1}）</p>
                {detail.source_quote_hash && <p className="mt-0.5 break-all font-mono text-[11px] text-fu-muted">hash {detail.source_quote_hash}</p>}
              </div>
            )}
            <div className="col-span-2"><p className="text-xs text-fu-muted">備考</p><p className="whitespace-pre-wrap">{detail.notes || '—'}</p></div>
          </div>

          <section>
            <h3 className="mb-2 text-sm font-medium">操作</h3>
            <div className="flex flex-wrap gap-2">
              {detail.status === 'draft' && <Button variant="primary" disabled={busy} onClick={() => void updateStatus('active')}>有効化する</Button>}
              {['active', 'pending_renewal', 'expired'].includes(detail.status) && (
                <Button variant="primary" disabled={busy} onClick={() => void renew()}><RefreshCw />次期契約へ更新</Button>
              )}
              {['draft', 'active', 'pending_renewal'].includes(detail.status) && (
                <Button disabled={busy} onClick={() => void updateStatus('cancelled')}>解約・取消</Button>
              )}
              <Button className="text-fu-negative-text" disabled={busy} onClick={() => void archive()}>アーカイブ</Button>
            </div>
          </section>

          <section>
            <h3 className="mb-2 text-sm font-medium">契約明細スナップショット（{detail.lines.length}行）</h3>
            {detail.lines.length === 0 ? <Empty>明細スナップショットはありません。</Empty> : (
              <div className={table.wrap}>
                <table className={table.table}>
                  <thead>
                    <tr className={table.head}>
                      <th className={table.th}>品目</th>
                      <th className={cn(table.th, 'text-right')}>数量</th>
                      <th className={cn(table.th, 'text-right')}>単価</th>
                      <th className={cn(table.th, 'text-right')}>税抜金額</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lines.map((l) => (
                      <tr key={l.id} className={table.row}>
                        <td className={table.td}>{l.description} <span className="text-xs text-fu-muted">({BILLING_CYCLE_LABEL[l.billing_cycle]})</span></td>
                        <td className={cn(table.td, 'text-right tabular-nums')}>{l.quantity}</td>
                        <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(l.unit_price)}</td>
                        <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(l.net_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section>
            <h3 className="mb-2 text-sm font-medium">紐付く導入資産（{detail.assets.length}件）</h3>
            {detail.assets.length === 0 ? <Empty>紐付く導入資産はありません。</Empty> : (
              <ul className="space-y-2">
                {detail.assets.map((a) => (
                  <li key={a.id} className="flex items-center justify-between gap-2 rounded-fu-md border border-fu-line px-3 py-2 text-xs">
                    <div>
                      <p className="font-medium">{a.asset_code} {a.name}</p>
                      <p className="text-fu-muted">数量 {a.quantity}{a.serial_number ? ` · S/N ${a.serial_number}` : ''}{a.warranty_end_date ? ` · 保守期限 ${a.warranty_end_date}` : ''}</p>
                    </div>
                    <AssetBadge status={a.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </Modal>
  );
}

function AssetModal({ asset, accounts, onClose, onSaved }: { asset: InstalledAsset | null; accounts: Account[]; onClose: () => void; onSaved: (msg: string) => void }) {
  const products = useData<Product[]>('/products');
  const allContracts = useData<Contract[]>('/contracts');
  const [accountId, setAccountId] = useState(asset?.account_id ?? '');
  const [contractId, setContractId] = useState(asset?.contract_id ?? '');
  const [productId, setProductId] = useState(asset?.product_id ?? '');
  const [name, setName] = useState(asset?.name ?? '');
  const [serialNumber, setSerialNumber] = useState(asset?.serial_number ?? '');
  const [quantity, setQuantity] = useState(String(asset?.quantity ?? 1));
  const [status, setStatus] = useState<AssetStatus>(asset?.status ?? 'active');
  const [installedAt, setInstalledAt] = useState(asset?.installed_at ?? '');
  const [warrantyEndDate, setWarrantyEndDate] = useState(asset?.warranty_end_date ?? '');
  const [notes, setNotes] = useState(asset?.notes ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const accountContracts = (allContracts.data ?? []).filter((c) => !accountId || c.account_id === accountId);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!formOk(e.currentTarget)) return;
    setBusy(true); setError('');
    try {
      if (asset) {
        await api('PATCH', `/assets/${asset.id}`, {
          version: asset.version,
          contractId: contractId || null,
          name: name.trim(),
          serialNumber: serialNumber.trim(),
          quantity: Number(quantity),
          status,
          installedAt: installedAt || null,
          warrantyEndDate: warrantyEndDate || null,
          notes,
        });
        onSaved('導入資産を更新しました。');
      } else {
        await api('POST', '/assets', {
          accountId,
          contractId: contractId || null,
          productId: productId || null,
          name: name.trim(),
          serialNumber: serialNumber.trim(),
          quantity: Number(quantity),
          status,
          installedAt: installedAt || null,
          warrantyEndDate: warrantyEndDate || null,
          notes,
        });
        onSaved('導入資産を登録しました。');
      }
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  const archive = async () => {
    if (!asset) return;
    setBusy(true); setError('');
    try {
      await api('POST', `/assets/${asset.id}/archive`, { version: asset.version });
      onSaved(`導入資産 ${asset.asset_code} をアーカイブしました。`);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal label={asset ? '導入資産を編集' : '導入資産を登録'} onClose={onClose}>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <div className="flex items-center justify-between border-b border-fu-line px-5 py-4">
          <h2 className="text-base font-medium">{asset ? `導入資産を編集：${asset.asset_code}` : '導入資産を登録'}</h2>
          <CloseButton onClick={onClose} />
        </div>
        <div className="space-y-3 px-5 py-4">
          {!asset && (
            <Field label="取引先" error="取引先を選択してください。">
              {(p) => (
                <select {...p} required value={accountId} onChange={(e) => { setAccountId(e.target.value); setContractId(''); }} className={inputClass}>
                  <option value="">選択してください</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              )}
            </Field>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="紐付契約（任意）">
              {(p) => (
                <select {...p} value={contractId} onChange={(e) => setContractId(e.target.value)} className={inputClass}>
                  <option value="">なし</option>
                  {asset?.contract_id && !accountContracts.some((c) => c.id === asset.contract_id) && (
                    <option value={asset.contract_id}>{asset.contract_number ?? '現在の契約'}</option>
                  )}
                  {accountContracts.map((c) => <option key={c.id} value={c.id}>{c.contract_number} {c.title}</option>)}
                </select>
              )}
            </Field>
            {!asset && (
              <Field label="製品（任意）">
                {(p) => (
                  <select {...p} value={productId} onChange={(e) => {
                    const nextId = e.target.value;
                    setProductId(nextId);
                    const found = (products.data ?? []).find((pr) => pr.id === nextId);
                    if (found && !name.trim()) setName(found.name);
                  }} className={inputClass}>
                    <option value="">なし</option>
                    {(products.data ?? []).map((pr) => <option key={pr.id} value={pr.id}>{pr.code} {pr.name}</option>)}
                  </select>
                )}
              </Field>
            )}
          </div>
          <Field label="導入資産名">{(p) => <input {...p} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />}</Field>
          <div className="grid grid-cols-3 gap-3">
            <Field label="シリアル番号">{(p) => <input {...p} maxLength={120} value={serialNumber} onChange={(e) => setSerialNumber(e.target.value)} className={inputClass} />}</Field>
            <Field label="数量">{(p) => <input {...p} required type="number" min={1} max={1_000_000} step={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} className={inputClass} />}</Field>
            <Field label="状態">
              {(p) => (
                <select {...p} value={status} onChange={(e) => setStatus(e.target.value as AssetStatus)} className={inputClass}>
                  {(Object.keys(ASSET_STATUS_META) as AssetStatus[]).map((st) => (
                    <option key={st} value={st}>{ASSET_STATUS_META[st].label}</option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="導入日">{(p) => <input {...p} type="date" value={installedAt} onChange={(e) => setInstalledAt(e.target.value)} className={inputClass} />}</Field>
            <Field label="保守期限日">{(p) => <input {...p} type="date" value={warrantyEndDate} onChange={(e) => setWarrantyEndDate(e.target.value)} className={inputClass} />}</Field>
          </div>
          <Field label="備考">{(p) => <textarea {...p} rows={2} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} />}</Field>
          {asset && (
            <div className="flex justify-start">
              <Button className="text-fu-negative-text" disabled={busy} onClick={() => void archive()}>この導入資産をアーカイブ</Button>
            </div>
          )}
        </div>
        <FormFooter error={error} busy={busy} submit={asset ? '変更を保存' : '登録する'} onCancel={onClose} />
      </form>
    </Modal>
  );
}
