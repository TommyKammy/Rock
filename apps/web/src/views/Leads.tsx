import { Building2, Mail, Phone, Plus } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, type Me, api, useData } from '@/lib/api';
import { STAGES, money, stageLabel, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, SearchBox, Stale, Tile, cardClass, formOk, inputClass, selectClass, table, type Tone } from '@/ui/kit';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';
import { NobitaTextInput } from '@/ui/NobitaField';
import { ArchiveToggle, RestoreDialog } from '@/ui/ArchiveControls';

type LeadSource = 'web' | 'referral' | 'event' | 'outbound' | 'phone' | 'other';
type LeadStatus = 'new' | 'working' | 'qualified' | 'unqualified' | 'converted';
type Lead = {
  id: string; company_name: string; contact_name: string; title: string; email: string; phone: string; source: LeadSource; status: LeadStatus;
  estimated_amount: number; notes: string; custom: Record<string, unknown>; owner_id: string; owner_name: string;
  converted_at: string | null; converted_account_id: string | null; converted_contact_id: string | null; converted_deal_id: string | null;
  version: number; created_at: string; updated_at: string; touched_at: string;
  archived_at?: string | null;
};
type ConvertedAccount = { id: string; name: string; industry: string; owner_id: string; owner_name: string };
type ConvertedContact = { id: string; account_id: string; name: string; title: string; email: string; phone: string; owner_id: string; owner_name: string; is_primary: boolean };
type ConvertedDeal = { id: string; name: string; account_id: string; account_name: string; owner_id: string; owner_name: string; stage: string; amount: number; close_date: string };
type ConvertResult = { lead: Lead; account: ConvertedAccount; contact: ConvertedContact; deal: ConvertedDeal; converted: true; alreadyConverted?: true };
type ContactOption = { id: string; account_id: string; name: string; title: string; email: string };

const STATUSES: { id: LeadStatus; label: string; tone: Tone }[] = [
  { id: 'new', label: '新規', tone: 'blue' },
  { id: 'working', label: '対応中', tone: 'yellow' },
  { id: 'qualified', label: '有望', tone: 'green' },
  { id: 'unqualified', label: '対象外', tone: 'plain' },
  { id: 'converted', label: '変換済み', tone: 'green' },
];
const EDITABLE_STATUSES = STATUSES.filter((s) => s.id !== 'converted');
const SOURCES: { id: LeadSource; label: string }[] = [
  { id: 'web', label: 'Web' }, { id: 'referral', label: '紹介' }, { id: 'event', label: 'イベント' },
  { id: 'outbound', label: 'アウトバウンド' }, { id: 'phone', label: '電話' }, { id: 'other', label: 'その他' },
];
const statusMeta = (s: LeadStatus) => STATUSES.find((x) => x.id === s) ?? { id: s, label: s, tone: 'plain' as Tone };
const sourceLabel = (s: LeadSource) => SOURCES.find((x) => x.id === s)?.label ?? s;
const searchable = (l: Lead, term: string) => [l.company_name, l.contact_name, l.email, l.notes].some((v) => String(v).toLowerCase().includes(term));

/** Leads (見込み客): search/filter, create/edit, archive, and one-step conversion into an account, contact and deal. */
export function Leads({ me, rev, changed, say, open }: ViewProps) {
  const [archived, setArchived] = useState(false);
  const { data, error, reload } = useData<Lead[]>(archived ? '/leads?archived=1' : '/leads');
  const [text, setText] = useState(''); const [status, setStatus] = useState(''); const [owner, setOwner] = useState('');
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<Lead | null>(null);
  const [result, setResult] = useState<ConvertResult | null>(null);
  const [restoring, setRestoring] = useState<Lead | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);

  if (!data) return <Loading error={error} />;
  const term = text.trim().toLowerCase();
  const rows = data.filter((l) => (!status || l.status === status) && (!owner || l.owner_id === owner) && (!term || searchable(l, term)));
  const filtered = Boolean(term || status || owner);
  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        <SearchBox label="リードを探す" placeholder="会社・担当者・メール・メモ" value={text} onChange={setText} />
        <select aria-label="状態で絞り込む" value={status} onChange={(e) => setStatus(e.target.value)} className={selectClass}>
          <option value="">状態：すべて</option>
          {STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        {me.team.length > 1 && (
          <select aria-label="担当者で絞り込む" value={owner} onChange={(e) => setOwner(e.target.value)} className={selectClass}>
            <option value="">担当者：全員</option>
            {me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        )}
        <div className="ml-auto flex items-center gap-2">
          <ArchiveToggle archived={archived} onChange={(v) => { setArchived(v); setRestoring(null); setDetail(null); }} />
          {filtered && <Button size="sm" onClick={() => { setText(''); setStatus(''); setOwner(''); }}>絞り込みを解除</Button>}
          <Button onClick={() => setCreating(true)}><Plus />リードを追加</Button>
        </div>
      </div>
      {!rows.length ? (
        <div className={cn(cardClass, 'p-4')}><Empty>{archived ? 'アーカイブ済みのリードはありません。' : data.length ? '条件に合うリードはありません。' : 'まだリードはありません。「リードを追加」から登録できます。'}</Empty></div>
      ) : (
        <div className={table.wrap}>
          <table className={cn(table.table, 'min-w-[960px]')}>
            <thead>
              <tr className={table.head}>
                <th className={table.th}>会社・メモ</th><th className={table.th}>担当者</th><th className={table.th}>状態</th>
                <th className={cn(table.th, 'text-right')}>見込み金額</th><th className={table.th}>流入元</th><th className={table.th}>営業担当</th>
                {archived && <th className={cn(table.th, 'text-right')}>操作</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} onClick={archived ? undefined : () => setDetail(l)} className={cn(table.row, !archived && 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
                  <td className={table.td}>
                    {archived ? <span className="font-medium">{l.company_name}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setDetail(l); }} className="text-left font-medium underline-offset-4 hover:underline">{l.company_name}</button>}
                    <p className="mt-0.5 max-w-[280px] truncate text-xs text-fu-muted" title={l.notes}>{l.notes || 'メモなし'}{archived && l.archived_at ? '・アーカイブ ' + when(l.archived_at) : ''}</p>
                  </td>
                  <td className={cn(table.td, 'whitespace-nowrap')}>
                    <p>{l.contact_name || '担当者未記入'}</p>
                    <p className="mt-0.5 text-xs text-fu-muted">{l.title || '—'}</p>
                  </td>
                  <td className={table.td}>
                    <Badge tone={statusMeta(l.status).tone}>{statusMeta(l.status).label}</Badge>
                    {l.status === 'converted' && l.converted_at && <p className="mt-1 text-[11px] whitespace-nowrap text-fu-muted">{when(l.converted_at)} に変換</p>}
                  </td>
                  <td className={cn(table.td, 'text-right font-medium whitespace-nowrap tabular-nums')}>{money(l.estimated_amount)}</td>
                  <td className={cn(table.td, 'whitespace-nowrap text-fu-muted')}>{sourceLabel(l.source)}</td>
                  <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={l.owner_id} name={l.owner_name} />{l.owner_name}</span></td>
                  {archived && <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setRestoring(l)}>復元</Button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {detail && <LeadDrawer lead={detail} me={me} say={say} changed={changed} onClose={() => setDetail(null)} onOpenDeal={open} onConverted={(r) => { changed(); setResult(r); say(r.alreadyConverted ? 'このリードはすでに変換済みです。作成済みの商談を表示しています。' : `「${r.deal.name}」を作成しました。`); }} />}
      {creating && <LeadForm lead={null} me={me} onClose={() => setCreating(false)} onSaved={(saved, created) => { setCreating(false); changed(); say(created ? `「${saved.company_name}」をリードに追加しました。` : `「${saved.company_name}」を保存しました。`); }} />}
      {result && <ConvertResultDialog result={result} onClose={() => setResult(null)} onOpenDeal={() => { const id = result.deal.id; setResult(null); open(id); }} />}
      {restoring && <RestoreDialog title="リード" name={restoring.company_name} version={restoring.version} endpoint={`/leads/${restoring.id}/restore`} onClose={() => setRestoring(null)} onRestored={() => { const name = restoring.company_name; setRestoring(null); changed(); reload(); say(`「${name}」を復元しました。`); }} />}
    </>
  );
}

function LeadForm({ lead, me, onClose, onSaved }: { lead: Lead | null; me: Me; onClose: () => void; onSaved: (lead: Lead, created: boolean) => void }) {
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=lead');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const amountMan = Number(v.get('estimatedAmount') ?? 0);
    const body: Record<string, unknown> = {
      companyName: v.get('companyName'), contactName: v.get('contactName'), title: v.get('title'), email: v.get('email'), phone: v.get('phone'),
      source: v.get('source'), status: v.get('status'), estimatedAmount: Math.round(amountMan * 10_000), notes: v.get('notes'),
    };
    if (me.isManager) body.ownerId = v.get('ownerId');
    const custom = customFromForm(defs, v); if (custom !== undefined) body.custom = custom;
    setBusy(true); setError('');
    try {
      const saved = lead
        ? await api<Lead>('PATCH', `/leads/${lead.id}`, { version: lead.version, ...body })
        : await api<Lead>('POST', '/leads', body);
      onSaved(saved, !lead);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  const title = lead ? 'リードを編集' : 'リードを追加';
  return (
    <Modal label={title} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{title}</h2><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <div className="sm:col-span-2"><Field label="会社名" error="会社名を入力してください。">{(p) => <input {...p} name="companyName" required maxLength={120} pattern=".*\S.*" defaultValue={lead?.company_name} autoFocus className={inputClass} />}</Field></div>
          <Field label="担当者名（任意）">{(p) => <input {...p} name="contactName" maxLength={100} defaultValue={lead?.contact_name} className={inputClass} />}</Field>
          <Field label="役職（任意）">{(p) => <input {...p} name="title" maxLength={100} defaultValue={lead?.title} className={inputClass} />}</Field>
          <Field label="メールアドレス（任意）" error="メールアドレスの形式が正しくありません。">{(p) => <input {...p} name="email" type="email" maxLength={254} defaultValue={lead?.email} className={inputClass} />}</Field>
          <Field label="電話番号（任意）">{(p) => <input {...p} name="phone" maxLength={40} defaultValue={lead?.phone} className={inputClass} />}</Field>
          <Field label="流入元">{(p) => <select {...p} name="source" defaultValue={lead?.source ?? 'other'} className={inputClass}>{SOURCES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}</Field>
          <Field label="状態">{(p) => <select {...p} name="status" defaultValue={lead?.status ?? 'new'} className={inputClass}>{EDITABLE_STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}</Field>
          <Field label="見込み金額（万円）" error="0 以上の数字を入力してください。">{(p) => <input {...p} name="estimatedAmount" type="number" required min={0} max={100_000_000} step="any" inputMode="decimal" defaultValue={lead ? String(lead.estimated_amount / 10_000) : '0'} className={inputClass} />}</Field>
          {me.isManager && (
            <Field label="営業担当">{(p) => <select {...p} name="ownerId" defaultValue={lead?.owner_id ?? me.user.id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>
          )}
          <div className="sm:col-span-2"><Field label="メモ（任意）">{(p) => <NobitaTextInput {...p} name="notes" maxLength={4000} defaultValue={lead?.notes} placeholder="リードのメモ" minHeight="88px" />}</Field></div>
          <CustomFields defs={defs} current={(lead as (Lead & { custom?: Record<string, unknown> }) | null)?.custom} />
          <p className="text-xs leading-5 text-fu-muted sm:col-span-2">「変換済み」への変更やコンバートは一覧の「変換」から行います。</p>
        </div>
        <FormFooter error={error} busy={busy} submit={lead ? '保存' : '追加'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ConvertForm({ lead, onClose, onDone }: { lead: Lead; onClose: () => void; onDone: (r: ConvertResult) => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountId, setAccountId] = useState('');
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [contactId, setContactId] = useState('');
  useEffect(() => {
    let alive = true;
    api<Account[]>('GET', '/accounts').then((rows) => { if (alive) setAccounts(rows); }).catch(() => { if (alive) setAccounts([]); });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    let alive = true;
    setContactId('');
    if (!accountId) { setContacts([]); return () => { alive = false; }; }
    api<ContactOption[]>('GET', '/contacts?accountId=' + encodeURIComponent(accountId)).then((rows) => { if (alive) setContacts(rows); }).catch(() => { if (alive) setContacts([]); });
    return () => { alive = false; };
  }, [accountId]);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const body: Record<string, unknown> = {};
    const dealName = String(v.get('dealName') ?? '').trim(); if (dealName) body.dealName = dealName;
    const amountRaw = String(v.get('amount') ?? '').trim(); if (amountRaw !== '') body.amount = Math.round(Number(amountRaw) * 10_000);
    const closeDate = String(v.get('closeDate') ?? ''); if (closeDate) body.closeDate = closeDate;
    const stage = String(v.get('stage') ?? ''); if (stage) body.stage = stage;
    if (accountId) body.accountId = accountId;
    if (accountId && contactId) body.contactId = contactId;
    setBusy(true); setError('');
    try { onDone(await api<ConvertResult>('POST', `/leads/${lead.id}/convert`, body)); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="リードをコンバート" onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">リードをコンバート</h2><CloseButton onClick={onClose} /></div>
        <div className="px-5 pb-4">
          <p className="rounded-fu-md bg-fu-sunken px-3 py-2.5 text-[13px] leading-5 text-fu-body"><span className="font-medium">{lead.company_name}</span> の取引先・担当者・商談を用意し、リードを「変換済み」にします。既存の取引先・担当者があれば再利用できます。</p>
          <p className="mt-1.5 text-xs leading-5 text-fu-muted">空欄の項目は既定値を使います。作成後の取り消しはできません。</p>
        </div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="既存の取引先に紐づける（任意）">{(p) => <select {...p} name="accountId" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}><option value="">新しい取引先を作成</option>{(accounts ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>}</Field>
            <p className="mt-1.5 text-xs leading-5 text-fu-muted">既存の取引先を選ぶと、リードの会社名で取引先を新規作成しません。</p>
          </div>
          {accountId && <div className="sm:col-span-2">
            <Field label="既存の担当者を選ぶ（任意）">{(p) => <select {...p} name="contactId" value={contactId} onChange={(e) => setContactId(e.target.value)} className={inputClass}><option value="">リードの連絡先から新規作成</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? `（${c.title}）` : ''}</option>)}</select>}</Field>
            <p className="mt-1.5 text-xs leading-5 text-fu-muted">選べるのは、自分または部下が担当するこの取引先の担当者です。未選択ならリードの連絡先から新しく作成します。</p>
          </div>}
          <div className="sm:col-span-2"><Field label="商談名（任意）">{(p) => <input {...p} name="dealName" maxLength={100} placeholder={`${lead.company_name} 案件`} className={inputClass} />}</Field></div>
          <Field label="金額（万円・任意）" error="0 以上の数字を入力してください。">{(p) => <input {...p} name="amount" type="number" min={0} max={100_000_000} step="any" inputMode="decimal" placeholder={String(lead.estimated_amount / 10_000)} className={inputClass} />}</Field>
          <Field label="完了予定日（任意）">{(p) => <input {...p} name="closeDate" type="date" className={inputClass} />}</Field>
          <Field label="ステージ">{(p) => <select {...p} name="stage" defaultValue="discovery" className={inputClass}>{STAGES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}</Field>
          <p className="self-end text-xs leading-5 text-fu-muted">金額・完了予定日・ステージを空のままにすると、リードの見込み金額・30日後・ヒアリングを使います。</p>
        </div>
        <FormFooter error={error} busy={busy} submit="変換する" onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ArchiveDialog({ lead, onClose, onDone }: { lead: Lead; onClose: () => void; onDone: (l: Lead) => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const archive = async () => {
    setBusy(true); setError('');
    try { onDone(await api<Lead>('POST', `/leads/${lead.id}/archive`, { version: lead.version })); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="リードをアーカイブ" onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">リードをアーカイブ</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-5"><p className="text-sm leading-6 text-fu-body">「{lead.company_name}」をアーカイブしますか？ アーカイブしたリードは一覧に表示されなくなります。</p>{error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}</div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4"><Button onClick={onClose}>やめる</Button><Button variant="primary" disabled={busy} onClick={archive} className="bg-fu-negative text-fu-accent-ink hover:brightness-110">アーカイブする</Button></div>
    </Modal>
  );
}

function ConvertResultDialog({ result, onClose, onOpenDeal }: { result: ConvertResult; onClose: () => void; onOpenDeal: () => void }) {
  return (
    <Modal label="コンバート結果" onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{result.alreadyConverted ? '変換済みのリードです' : 'コンバートしました'}</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-5">
        <p role="status" className="rounded-fu-md bg-fu-positive-soft px-3 py-2.5 text-[13px] leading-5 text-fu-positive-text">
          {result.alreadyConverted ? 'このリードはすでに変換済みでした。新しく作成せず、作成済みの取引先・担当者・商談を表示しています。' : `「${result.lead.company_name}」を取引先・担当者・商談に変換しました。`}
        </p>
        <dl className="mt-4 grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-2.5 rounded-fu-lg border border-fu-line bg-fu-sunken/60 p-4 text-[13px]">
          <dt className="text-fu-muted">取引先</dt><dd className="font-medium">{result.account.name}</dd>
          <dt className="text-fu-muted">担当者</dt><dd>{result.contact.name}{result.contact.title ? `（${result.contact.title}）` : ''}</dd>
          <dt className="text-fu-muted">商談</dt><dd><span className="font-medium">{result.deal.name}</span><span className="ml-2 text-fu-muted">{stageLabel(result.deal.stage)} ・ {money(result.deal.amount)} ・ 完了予定 {result.deal.close_date}</span></dd>
          <dt className="text-fu-muted">営業担当</dt><dd>{result.deal.owner_name}</dd>
        </dl>
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4"><Button onClick={onClose}>閉じる</Button><Button variant="primary" onClick={onOpenDeal}>商談を開く</Button></div>
    </Modal>
  );
}

/** Detail panel for a lead with edit, conversion and archive actions integrated. */
function LeadDrawer({ lead, me, say, changed, onClose, onOpenDeal, onConverted }: {
  lead: Lead; me: Me; say: (m: string, bad?: boolean) => void; changed: () => void; onClose: () => void; onOpenDeal: (dealId: string) => void; onConverted: (r: ConvertResult) => void;
}) {
  const [current, setCurrent] = useState(lead);
  const [editing, setEditing] = useState(false);
  const [converting, setConverting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=lead');
  const customRows = (defs ?? []).filter((d) => d.active && current.custom?.[d.key] !== undefined && current.custom?.[d.key] !== '');
  return (
    <>
      <Modal drawer label={`リード ${current.company_name}`} onClose={onClose}>
        <div className="flex h-full flex-col">
          <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
            <Tile icon={Building2} tone="blue" />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-fu-muted">リード</p>
              <h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{current.company_name}</h2>
              <p className="mt-1 text-xs text-fu-muted">{current.contact_name || '担当者未記入'}{current.title ? `・${current.title}` : ''}</p>
              <div className="mt-2"><Badge tone={statusMeta(current.status).tone}>{statusMeta(current.status).label}</Badge></div>
            </div>
            <CloseButton onClick={onClose} />
          </header>
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex flex-wrap gap-2">
              {current.status === 'converted' ? (
                current.converted_deal_id && <Button size="sm" variant="primary" onClick={() => { onClose(); onOpenDeal(current.converted_deal_id!); }}>作成済みの商談を開く</Button>
              ) : (
                <>
                  <Button size="sm" variant="primary" onClick={() => setConverting(true)}>変換</Button>
                  <Button size="sm" onClick={() => setEditing(true)}>編集</Button>
                  <Button size="sm" className="text-fu-negative-text" onClick={() => setArchiving(true)}>アーカイブ</Button>
                </>
              )}
            </div>
            <dl className="grid grid-cols-2 gap-3 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-3 text-[13px]">
              <div><dt className="text-xs text-fu-muted">見込み金額</dt><dd className="mt-0.5 font-medium tabular-nums">{money(current.estimated_amount)}</dd></div>
              <div><dt className="text-xs text-fu-muted">流入元</dt><dd className="mt-0.5">{sourceLabel(current.source)}</dd></div>
              <div className="col-span-2"><dt className="text-xs text-fu-muted">営業担当</dt><dd className="mt-1 flex items-center gap-2"><Avatar id={current.owner_id} name={current.owner_name} />{current.owner_name}</dd></div>
              {current.converted_at && <div className="col-span-2"><dt className="text-xs text-fu-muted">変換日時</dt><dd className="mt-0.5">{when(current.converted_at)}</dd></div>}
            </dl>
            <section>
              <h3 className="mb-2 text-sm font-medium">連絡先</h3>
              <dl className="overflow-hidden rounded-fu-md border border-fu-line">
                <div className="flex items-start gap-3 border-b border-fu-line px-3 py-2.5"><dt className="flex w-20 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Mail className="size-3.5" />メール</dt><dd className="min-w-0 flex-1 text-[13px] break-all">{current.email || <span className="text-fu-muted">未登録</span>}</dd></div>
                <div className="flex items-start gap-3 px-3 py-2.5"><dt className="flex w-20 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Phone className="size-3.5" />電話</dt><dd className="min-w-0 flex-1 text-[13px]">{current.phone || <span className="text-fu-muted">未登録</span>}</dd></div>
              </dl>
            </section>
            <section>
              <h3 className="mb-2 text-sm font-medium">メモ</h3>
              <p className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-[13px] leading-6 whitespace-pre-wrap">{current.notes || <span className="text-fu-muted">メモなし</span>}</p>
            </section>
            {customRows.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">カスタム項目</h3>
                <dl className="grid grid-cols-2 gap-3 rounded-fu-md border border-fu-line px-3 py-2.5">
                  {customRows.map((d) => { const v = current.custom?.[d.key]; return <div key={d.key}><dt className="text-xs text-fu-muted">{d.label}</dt><dd className="mt-0.5 text-[13px] whitespace-pre-wrap">{typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : String(v)}</dd></div>; })}
                </dl>
              </section>
            )}
          </div>
        </div>
      </Modal>
      {editing && <LeadForm lead={current} me={me} onClose={() => setEditing(false)} onSaved={(saved) => { setCurrent(saved); setEditing(false); changed(); say(`「${saved.company_name}」を保存しました。`); }} />}
      {converting && <ConvertForm lead={current} onClose={() => setConverting(false)} onDone={(r) => { setConverting(false); onClose(); onConverted(r); }} />}
      {archiving && <ArchiveDialog lead={current} onClose={() => setArchiving(false)} onDone={(l) => { setArchiving(false); say(`「${l.company_name}」をアーカイブしました。`); onClose(); changed(); }} />}
    </>
  );
}
