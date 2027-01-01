import { Plus } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import {
  type Account, ApiError, type CaseCategory, type CaseDetail, type CasePriority, type CaseRow,
  type CaseStatus, type Contract, type InstalledAsset, type Product, api, useData,
} from '@/lib/api';
import { when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, Stale, formOk, inputClass, selectClass, table } from '@/ui/kit';

const CATEGORY_META: Record<CaseCategory, string> = {
  inquiry: '問い合わせ',
  complaint: 'クレーム',
  defect: '製品不具合',
  rma: '返品・交換（RMA）',
  billing: '請求・契約',
  other: 'その他',
};

const PRIORITY_META: Record<CasePriority, { label: string; tone: 'plain' | 'blue' | 'yellow' | 'red' }> = {
  low: { label: '低', tone: 'plain' },
  normal: { label: '中', tone: 'blue' },
  high: { label: '高', tone: 'yellow' },
  urgent: { label: '緊急', tone: 'red' },
};

const STATUS_META: Record<CaseStatus, { label: string; tone: 'plain' | 'blue' | 'green' | 'yellow' | 'red' }> = {
  new: { label: '受付', tone: 'blue' },
  triaging: { label: '一次切り分け', tone: 'yellow' },
  in_progress: { label: '対応中', tone: 'yellow' },
  waiting_customer: { label: '顧客確認待ち', tone: 'plain' },
  resolved: { label: '解決済み', tone: 'green' },
  closed: { label: 'クローズ', tone: 'plain' },
};

const EVENT_LABEL: Record<string, string> = {
  created: '起票',
  comment: 'コメント',
  customer_reply: '顧客返信記録',
  internal_note: '社内メモ',
  status_change: '状態変更',
  owner_change: '担当変更',
};

function StatusBadge({ status }: { status: CaseStatus }) {
  const m = STATUS_META[status] ?? { label: status, tone: 'plain' as const };
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

function PriorityBadge({ priority }: { priority: CasePriority }) {
  const m = PRIORITY_META[priority] ?? { label: priority, tone: 'plain' as const };
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

export function Cases({ rev, changed, say }: ViewProps) {
  const [statusFilter, setStatusFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [localRev, setLocalRev] = useState(0);

  const qs = new URLSearchParams();
  if (statusFilter) qs.set('status', statusFilter);
  if (priorityFilter) qs.set('priority', priorityFilter);
  if (categoryFilter) qs.set('category', categoryFilter);
  if (overdueOnly) qs.set('overdue', '1');
  const path = `/cases${qs.toString() ? `?${qs.toString()}` : ''}`;

  const cases = useData<CaseRow[]>(path);
  const accounts = useData<Account[]>('/accounts');

  const refresh = () => {
    setLocalRev((n) => n + 1);
    changed();
    cases.reload();
  };

  useEffect(() => {
    if (rev || localRev) cases.reload();
  }, [rev, localRev, cases.reload]);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="ステータス" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={selectClass}>
            <option value="">すべての状態</option>
            {(Object.keys(STATUS_META) as CaseStatus[]).map((st) => (
              <option key={st} value={st}>{STATUS_META[st].label}</option>
            ))}
          </select>
          <select aria-label="優先度" value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)} className={selectClass}>
            <option value="">すべての優先度</option>
            {(Object.keys(PRIORITY_META) as CasePriority[]).map((p) => (
              <option key={p} value={p}>{PRIORITY_META[p].label}</option>
            ))}
          </select>
          <select aria-label="カテゴリ" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} className={selectClass}>
            <option value="">すべての種別</option>
            {(Object.keys(CATEGORY_META) as CaseCategory[]).map((cat) => (
              <option key={cat} value={cat}>{CATEGORY_META[cat]}</option>
            ))}
          </select>
          <label className="inline-flex items-center gap-1.5 rounded-fu-md border border-fu-line bg-fu-surface px-2.5 py-1.5 text-xs text-fu-body">
            <input type="checkbox" checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} />
            期限超過のみ
          </label>
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}>
          <Plus />ケースを起票
        </Button>
      </div>

      <Stale error={cases.error} />
      {!cases.data ? (
        <Loading error={cases.error} />
      ) : cases.data.length === 0 ? (
        <Empty>該当するケース・クレームはありません。</Empty>
      ) : (
        <div tabIndex={0} role="region" aria-label="ケース・クレーム一覧" className={table.wrap}>
          <table className={cn(table.table, 'min-w-[860px]')}>
            <thead>
              <tr className={table.head}>
                <th scope="col" className={table.th}>ケース番号</th>
                <th scope="col" className={table.th}>件名 / 取引先</th>
                <th scope="col" className={table.th}>種別</th>
                <th scope="col" className={table.th}>優先度</th>
                <th scope="col" className={table.th}>状態</th>
                <th scope="col" className={table.th}>対応期限</th>
                <th scope="col" className={table.th}>担当</th>
              </tr>
            </thead>
            <tbody>
              {cases.data.map((cs) => (
                <tr key={cs.id} className={cn(table.row, 'cursor-pointer hover:bg-fu-hover')} onClick={() => setSelectedId(cs.id)}>
                  <td className={cn(table.td, 'font-mono text-xs whitespace-nowrap')}>{cs.case_number}</td>
                  <td className={table.td}>
                    <div className="font-medium">{cs.subject}</div>
                    <div className="text-xs text-fu-muted">
                      {cs.account_name ?? '—'}
                      {cs.contract_number ? ` · ${cs.contract_number}` : ''}
                      {cs.asset_code ? ` · ${cs.asset_code}` : ''}
                      {cs.rma_number ? ` · RMA ${cs.rma_number}` : ''}
                    </div>
                  </td>
                  <td className={cn(table.td, 'text-xs whitespace-nowrap')}>{CATEGORY_META[cs.category] ?? cs.category}</td>
                  <td className={table.td}><PriorityBadge priority={cs.priority} /></td>
                  <td className={table.td}>
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusBadge status={cs.status} />
                      {cs.is_overdue && <Badge tone="red">期限超過</Badge>}
                    </div>
                  </td>
                  <td className={cn(table.td, 'text-xs whitespace-nowrap tabular-nums')}>{cs.due_at ?? '—'}</td>
                  <td className={cn(table.td, 'text-xs whitespace-nowrap')}>{cs.owner_name ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <CaseCreateModal
          accounts={accounts.data ?? []}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            say('ケースを起票しました。');
            refresh();
            setSelectedId(id);
          }}
        />
      )}

      {selectedId && (
        <CaseDrawer
          id={selectedId}
          say={say}
          onClose={() => setSelectedId(null)}
          onChanged={refresh}
        />
      )}
    </>
  );
}

function CaseCreateModal({ accounts, onClose, onCreated }: { accounts: Account[]; onClose: () => void; onCreated: (id: string) => void }) {
  const contracts = useData<Contract[]>('/contracts');
  const assets = useData<InstalledAsset[]>('/assets');
  const products = useData<Product[]>('/products');

  const [accountId, setAccountId] = useState('');
  const [contractId, setContractId] = useState('');
  const [assetId, setAssetId] = useState('');
  const [productId, setProductId] = useState('');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<CaseCategory>('inquiry');
  const [priority, setPriority] = useState<CasePriority>('normal');
  const [dueAt, setDueAt] = useState('');
  const [rmaNumber, setRmaNumber] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const accountContracts = (contracts.data ?? []).filter((c) => !accountId || c.account_id === accountId);
  const accountAssets = (assets.data ?? []).filter((a) => !accountId || a.account_id === accountId);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!formOk(e.currentTarget)) return;
    setBusy(true); setError('');
    try {
      const created = await api<CaseDetail>('POST', '/cases', {
        accountId,
        contractId: contractId || null,
        assetId: assetId || null,
        productId: productId || null,
        subject: subject.trim(),
        description,
        category,
        priority,
        dueAt: dueAt || null,
        rmaNumber: rmaNumber.trim(),
      });
      onCreated(created.id);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal wide label="ケースを起票" onClose={onClose}>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <div className="flex items-center justify-between border-b border-fu-line px-5 py-4">
          <h2 className="text-base font-medium">ケース・クレームを起票</h2>
          <CloseButton onClick={onClose} />
        </div>
        <div className="grid gap-3 px-5 py-4 sm:grid-cols-2">
          <Field label="取引先" error="取引先を選択してください。">
            {(p) => (
              <select {...p} required value={accountId} onChange={(e) => { setAccountId(e.target.value); setContractId(''); setAssetId(''); }} className={inputClass}>
                <option value="">選択してください</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            )}
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="種別">
              {(p) => (
                <select {...p} value={category} onChange={(e) => setCategory(e.target.value as CaseCategory)} className={inputClass}>
                  {(Object.keys(CATEGORY_META) as CaseCategory[]).map((cat) => (
                    <option key={cat} value={cat}>{CATEGORY_META[cat]}</option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="優先度">
              {(p) => (
                <select {...p} value={priority} onChange={(e) => setPriority(e.target.value as CasePriority)} className={inputClass}>
                  {(Object.keys(PRIORITY_META) as CasePriority[]).map((pr) => (
                    <option key={pr} value={pr}>{PRIORITY_META[pr].label}</option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="件名" error="件名を入力してください。">
              {(p) => <input {...p} required maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} className={inputClass} />}
            </Field>
          </div>
          <Field label="関連契約（任意）">
            {(p) => (
              <select {...p} value={contractId} onChange={(e) => setContractId(e.target.value)} className={inputClass}>
                <option value="">なし</option>
                {accountContracts.map((c) => <option key={c.id} value={c.id}>{c.contract_number} {c.title}</option>)}
              </select>
            )}
          </Field>
          <Field label="関連導入資産（任意）">
            {(p) => (
              <select {...p} value={assetId} onChange={(e) => setAssetId(e.target.value)} className={inputClass}>
                <option value="">なし</option>
                {accountAssets.map((a) => <option key={a.id} value={a.id}>{a.asset_code} {a.name}</option>)}
              </select>
            )}
          </Field>
          <Field label="関連製品（任意）">
            {(p) => (
              <select {...p} value={productId} onChange={(e) => setProductId(e.target.value)} className={inputClass}>
                <option value="">なし</option>
                {(products.data ?? []).map((pr) => <option key={pr.id} value={pr.id}>{pr.code} {pr.name}</option>)}
              </select>
            )}
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="対応期限">{(p) => <input {...p} type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} className={inputClass} />}</Field>
            <Field label="返品・RMA番号">{(p) => <input {...p} maxLength={80} value={rmaNumber} onChange={(e) => setRmaNumber(e.target.value)} className={inputClass} />}</Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="詳細内容">{(p) => <textarea {...p} rows={3} maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} className={inputClass} />}</Field>
          </div>
        </div>
        <FormFooter error={error} busy={busy} submit="起票する" onCancel={onClose} />
      </form>
    </Modal>
  );
}

export function CaseDrawer({ id, say, onClose, onChanged }: { id: string; say: (m: string, bad?: boolean) => void; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [rootCause, setRootCause] = useState('');
  const [correctiveAction, setCorrectiveAction] = useState('');
  const [actionDueDate, setActionDueDate] = useState('');
  const [rmaNumber, setRmaNumber] = useState('');
  const [capaVersion, setCapaVersion] = useState(1);
  const [conflict, setConflict] = useState(false);
  const [noteKind, setNoteKind] = useState<'comment' | 'customer_reply' | 'internal_note'>('comment');
  const [noteBody, setNoteBody] = useState('');

  const syncFields = (d: CaseDetail) => {
    setRootCause(d.root_cause ?? '');
    setCorrectiveAction(d.corrective_action ?? '');
    setActionDueDate(d.action_due_date ?? '');
    setRmaNumber(d.rma_number ?? '');
    setCapaVersion(d.version);
  };

  const load = (syncCapa = false) =>
    api<CaseDetail>('GET', `/cases/${id}`).then(
      (d) => {
        setDetail(d);
        setError('');
        if (syncCapa) {
          syncFields(d);
          setConflict(false);
        }
      },
      (e) => setError((e as Error).message),
    );
  useEffect(() => {
    setDetail(null); setError(''); setConflict(false);
    void load(true);
  }, [id]);

  if (!detail) {
    return (
      <Modal drawer label="ケース詳細" onClose={onClose}>
        <div className="p-5"><Loading error={error} /><div className="mt-3"><CloseButton onClick={onClose} /></div></div>
      </Modal>
    );
  }

  const updateStatus = async (status: CaseStatus) => {
    setBusy(true); setError('');
    const submittedVersion = detail.version;
    try {
      const updated = await api<CaseDetail>('PATCH', `/cases/${detail.id}`, { version: submittedVersion, status });
      setDetail(updated);
      setCapaVersion((cur) => (cur === submittedVersion ? updated.version : cur));
      setConflict(false);
      onChanged();
      say(`ステータスを「${STATUS_META[status].label}」に更新しました。`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code !== 'LOCK_CONFLICT') setConflict(true);
      setError((e as Error).message);
    } finally { setBusy(false); }
  };

  const saveCapa = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const updated = await api<CaseDetail>('PATCH', `/cases/${detail.id}`, {
        version: capaVersion,
        rootCause,
        correctiveAction,
        actionDueDate: actionDueDate || null,
        rmaNumber: rmaNumber.trim(),
      });
      setDetail(updated); syncFields(updated); setConflict(false); onChanged();
      say('原因・対策・RMA情報を保存しました。');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code !== 'LOCK_CONFLICT') setConflict(true);
      setError((err as Error).message);
    } finally { setBusy(false); }
  };

  const postEvent = async (e: FormEvent) => {
    e.preventDefault();
    if (!noteBody.trim()) return;
    setBusy(true); setError('');
    try {
      await api('POST', `/cases/${detail.id}/events`, { kind: noteKind, body: noteBody.trim() });
      setNoteBody('');
      await load(false);
      onChanged();
      say('対応記録を追加しました。');
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  const archive = async () => {
    setBusy(true); setError('');
    try {
      await api('POST', `/cases/${detail.id}/archive`, { version: detail.version });
      setConflict(false);
      say(`ケース ${detail.case_number} をアーカイブしました。`);
      onChanged();
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      setError((e as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <Modal drawer label={`ケース ${detail.case_number}`} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{detail.account_name ?? '—'}{detail.contract_number ? ` · ${detail.contract_number}` : ''}{detail.asset_code ? ` · ${detail.asset_code}` : ''}</p>
            <h2 className="text-lg leading-6 font-medium">{detail.case_number} {detail.subject}</h2>
            <div className="mt-2 flex flex-wrap gap-2">
              <StatusBadge status={detail.status} />
              <PriorityBadge priority={detail.priority} />
              <Badge tone="plain">{CATEGORY_META[detail.category] ?? detail.category}</Badge>
              {detail.is_overdue && <Badge tone="red">期限超過</Badge>}
            </div>
          </div>
          <CloseButton onClick={onClose} />
        </header>
        {error && (
          <div role="alert" className="flex items-center justify-between gap-2 bg-fu-negative-soft px-5 py-2 text-xs text-fu-negative-text">
            <span>{error}</span>
            {conflict && (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load(true)}>最新を読み直す</Button>
            )}
          </div>
        )}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <div><p className="text-xs text-fu-muted">担当 / 更新</p><p>{detail.owner_name ?? '—'} · {when(detail.updated_at)}</p></div>
            <div><p className="text-xs text-fu-muted">対応期限</p><p className="tabular-nums">{detail.due_at ?? '—'}</p></div>
            {detail.resolved_at && <div><p className="text-xs text-fu-muted">解決日時</p><p>{when(detail.resolved_at)}</p></div>}
            {detail.closed_at && <div><p className="text-xs text-fu-muted">クローズ日時</p><p>{when(detail.closed_at)}</p></div>}
            <div className="col-span-2"><p className="text-xs text-fu-muted">内容</p><p className="whitespace-pre-wrap">{detail.description || '—'}</p></div>
          </div>

          <section>
            <h3 className="mb-2 text-sm font-medium">ステータス更新</h3>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(STATUS_META) as CaseStatus[]).map((st) => (
                <Button key={st} size="sm" variant={detail.status === st ? 'primary' : 'outline'} disabled={busy || detail.status === st} onClick={() => void updateStatus(st)}>
                  {STATUS_META[st].label}
                </Button>
              ))}
              <Button size="sm" className="text-fu-negative-text" disabled={busy} onClick={() => void archive()}>アーカイブ</Button>
            </div>
          </section>

          <form onSubmit={(e) => void saveCapa(e)} className="space-y-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-3">
            <h3 className="text-sm font-medium">原因・対策・返品（CAPA / RMA）</h3>
            <Field label="原因">{(p) => <textarea {...p} rows={2} maxLength={2000} value={rootCause} onChange={(e) => setRootCause(e.target.value)} className={inputClass} />}</Field>
            <Field label="是正・恒久対策">{(p) => <textarea {...p} rows={2} maxLength={2000} value={correctiveAction} onChange={(e) => setCorrectiveAction(e.target.value)} className={inputClass} />}</Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="対策期限">{(p) => <input {...p} type="date" value={actionDueDate} onChange={(e) => setActionDueDate(e.target.value)} className={inputClass} />}</Field>
              <Field label="返品・RMA番号">{(p) => <input {...p} maxLength={80} value={rmaNumber} onChange={(e) => setRmaNumber(e.target.value)} className={inputClass} />}</Field>
            </div>
            <div className="flex justify-end gap-2">
              {(conflict || detail.version !== capaVersion) && (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load(true)}>最新を読み直す</Button>
              )}
              <Button type="submit" size="sm" variant="primary" disabled={busy}>原因・対策を保存</Button>
            </div>
          </form>

          <section>
            <h3 className="mb-2 text-sm font-medium">対応記録を追加</h3>
            <form onSubmit={(e) => void postEvent(e)} className="space-y-2">
              <div className="flex gap-2">
                <select aria-label="記録種別" value={noteKind} onChange={(e) => setNoteKind(e.target.value as 'comment' | 'customer_reply' | 'internal_note')} className={selectClass}>
                  <option value="comment">コメント</option>
                  <option value="customer_reply">顧客返信記録</option>
                  <option value="internal_note">社内メモ</option>
                </select>
              </div>
              <textarea rows={2} maxLength={4000} value={noteBody} onChange={(e) => setNoteBody(e.target.value)} placeholder="対応内容・調査結果・顧客への連絡内容など" className={cn(inputClass, 'w-full')} />
              <div className="flex justify-end">
                <Button type="submit" size="sm" variant="primary" disabled={busy || !noteBody.trim()}>記録を追加</Button>
              </div>
            </form>
          </section>

          <section>
            <h3 className="mb-2 text-sm font-medium">履歴（{detail.events.length}件）</h3>
            {detail.events.length === 0 ? <Empty>履歴はありません。</Empty> : (
              <ul className="space-y-2">
                {detail.events.map((ev) => (
                  <li key={ev.id} className="rounded-fu-md border border-fu-line px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{EVENT_LABEL[ev.kind] ?? ev.kind} · {ev.actor_name ?? '—'}</span>
                      <span className="text-fu-muted">{when(ev.created_at)}</span>
                    </div>
                    {ev.kind === 'status_change' ? (
                      <p className="mt-1 text-fu-body">{STATUS_META[ev.old_value as CaseStatus]?.label ?? ev.old_value} → {STATUS_META[ev.new_value as CaseStatus]?.label ?? ev.new_value}</p>
                    ) : ev.body ? (
                      <p className="mt-1 whitespace-pre-wrap text-fu-body">{ev.body}</p>
                    ) : null}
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
