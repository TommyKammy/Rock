import { Mail, Phone, Plus, Smartphone } from 'lucide-react';
import { type FormEvent, useDeferredValue, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, type Me, api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, SearchBox, Stale, cardClass, formOk, inputClass, selectClass, table } from '@/ui/kit';
import { AccountDrawer } from './AccountDrawer';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';

export type Contact = {
  id: string; account_id: string; account_name: string; owner_id: string; owner_name: string;
  name: string; title: string; department: string; email: string; phone: string; mobile: string;
  is_primary: boolean; custom: Record<string, unknown>; version: number;
};

/** 取引先担当者: searchable by server-side q, filterable by accountId, with create/edit/archive. */
export function Contacts({ me, rev, changed, say, open }: ViewProps) {
  const [text, setText] = useState('');
  const [accountId, setAccountId] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [archiving, setArchiving] = useState<Contact | null>(null);
  const q = useDeferredValue(text.trim());
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (accountId) params.set('accountId', accountId);
  const query = params.toString();
  const { data, error, reload } = useData<Contact[]>(`/contacts${query ? `?${query}` : ''}`);
  const { data: accounts } = useData<Account[]>('/accounts');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);

  const accountList = [...(accounts ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const filtered = Boolean(q || accountId);

  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchBox label="担当者を探す" placeholder="氏名・メール・部署・取引先名" value={text} onChange={setText} />
          <select aria-label="取引先で絞り込む" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={cn(selectClass, 'max-w-[240px]')}>
            <option value="">取引先：すべて</option>
            {accountList.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          {data && <span className="text-xs text-fu-muted tabular-nums">{data.length}名</span>}
        </div>
        <Button variant="primary" onClick={() => setEditing('new')}><Plus />担当者を追加</Button>
      </div>
      {!data ? <Loading error={error} /> : !data.length ? (
        <div className={cn(cardClass, 'p-4')}><Empty>{filtered ? '条件に合う担当者はいません。' : '閲覧できる担当者がいません。'}</Empty></div>
      ) : (
        <div className={table.wrap}>
          <table className={cn(table.table, 'min-w-[900px]')}>
            <thead>
              <tr className={table.head}>
                <th className={table.th}>氏名・役職</th>
                <th className={table.th}>取引先</th>
                <th className={table.th}>連絡先</th>
                <th className={table.th}>担当営業</th>
                <th className={cn(table.th, 'text-right')}><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id} className={table.row}>
                  <td className={table.td}>
                    <div className="flex items-center gap-2.5">
                      <Avatar id={c.id} name={c.name} size={28} />
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-1.5 font-medium">{c.name}{c.is_primary && <Badge tone="blue">主担当</Badge>}</p>
                        <p className="mt-0.5 text-xs text-fu-muted">{[c.title, c.department].filter(Boolean).join('・') || '役職・部署未記入'}</p>
                      </div>
                    </div>
                  </td>
                  <td className={cn(table.td, 'whitespace-nowrap')}>
                    <button type="button" onClick={() => setDetailId(c.account_id)} className="text-left font-medium underline-offset-4 hover:underline" title="取引先の詳細を開く">{c.account_name}</button>
                  </td>
                  <td className={table.td}>
                    {c.email || c.phone || c.mobile ? (
                      <div className="flex flex-col gap-0.5 text-xs leading-4 text-fu-muted">
                        {c.email && <span className="inline-flex items-center gap-1.5"><Mail className="size-3 shrink-0" />{c.email}</span>}
                        {c.phone && <span className="inline-flex items-center gap-1.5"><Phone className="size-3 shrink-0" />{c.phone}</span>}
                        {c.mobile && <span className="inline-flex items-center gap-1.5"><Smartphone className="size-3 shrink-0" />{c.mobile}</span>}
                      </div>
                    ) : <span className="text-xs text-fu-muted">未登録</span>}
                  </td>
                  <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={c.owner_id} name={c.owner_name} />{c.owner_name}</span></td>
                  <td className={table.td}>
                    <div className="flex justify-end gap-1.5">
                      <Button size="sm" onClick={() => setEditing(c)} aria-label={`${c.name}を編集`}>編集</Button>
                      <Button size="sm" onClick={() => setArchiving(c)} aria-label={`${c.name}をアーカイブ`}>アーカイブ</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-xs leading-5 text-fu-muted">担当者の連絡先は、担当営業とその上長（自分に見える範囲）だけに表示されます。</p>
      {detailId && <AccountDrawer key={`${detailId}-${rev}`} accountId={detailId} open={open} onClose={() => setDetailId(null)} me={me} />}
      {editing && (
        <ContactForm
          contact={editing === 'new' ? null : editing}
          accounts={accountList}
          defaultAccountId={accountId}
          me={me}
          onClose={() => setEditing(null)}
          onSaved={(saved, created) => { setEditing(null); changed(); say(`「${saved.name}」を${created ? '追加' : '保存'}しました。`); }}
        />
      )}
      {archiving && (
        <ArchiveContact
          contact={archiving}
          onClose={() => setArchiving(null)}
          onArchived={() => { const name = archiving.name; setArchiving(null); changed(); say(`「${name}」をアーカイブしました。`); }}
        />
      )}
    </>
  );
}

/** Create/edit dialog for a contact. Reps never see nor send ownerId; managers can reassign inside their visible team. */
export function ContactForm({ contact, accounts, defaultAccountId, me, onClose, onSaved }: {
  contact: Contact | null; accounts: Account[]; defaultAccountId?: string; me: Me;
  onClose: () => void; onSaved: (saved: Contact, created: boolean) => void;
}) {
  const [account, setAccount] = useState(contact?.account_id ?? defaultAccountId ?? '');
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=contact');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const isEdit = Boolean(contact);
  const title = isEdit ? '担当者を編集' : '担当者を追加';
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation();
    const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const body: Record<string, unknown> = {
      name: String(v.get('name') ?? ''), title: String(v.get('title') ?? ''), department: String(v.get('department') ?? ''),
      email: String(v.get('email') ?? ''), phone: String(v.get('phone') ?? ''), mobile: String(v.get('mobile') ?? ''),
      isPrimary: v.get('isPrimary') === 'on',
    };
    if (me.isManager) body.ownerId = String(v.get('ownerId') ?? '');
    const custom = customFromForm(defs, v); if (custom !== undefined) body.custom = custom;
    setBusy(true); setError('');
    try {
      const saved = isEdit && contact
        ? await api<Contact>('PATCH', `/contacts/${contact.id}`, { ...body, version: contact.version })
        : await api<Contact>('POST', '/contacts', { ...body, accountId: account });
      onSaved(saved, !isEdit);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label={title} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4">
          <div><h2 className="text-base font-medium tracking-[-0.01em]">{title}</h2><p className="mt-1 text-[13px] text-fu-muted">連絡先は、担当営業とその上長だけが閲覧できます。</p></div>
          <CloseButton onClick={onClose} />
        </div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            {isEdit && contact ? (
              <Field label="取引先">{() => <div className={cn(inputClass, 'flex items-center bg-fu-sunken text-fu-muted')}>{contact.account_name}</div>}</Field>
            ) : (
              <Field label="取引先" error="取引先を選んでください。">
                {(p) => <select {...p} name="accountId" required value={account} onChange={(e) => setAccount(e.target.value)} className={inputClass}><option value="">選んでください</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>}
              </Field>
            )}
          </div>
          <Field label="氏名" error="氏名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} pattern=".*\S.*" defaultValue={contact?.name} autoFocus className={inputClass} />}</Field>
          <Field label="役職（任意）">{(p) => <input {...p} name="title" maxLength={60} defaultValue={contact?.title} placeholder="例：部長" className={inputClass} />}</Field>
          <Field label="部署（任意）">{(p) => <input {...p} name="department" maxLength={60} defaultValue={contact?.department} placeholder="例：情報システム部" className={inputClass} />}</Field>
          <Field label="メールアドレス（任意）" error="メールアドレスの形式が正しくありません。">{(p) => <input {...p} name="email" type="email" maxLength={254} defaultValue={contact?.email} placeholder="name@example.example" className={inputClass} />}</Field>
          <Field label="電話番号（任意）">{(p) => <input {...p} name="phone" type="tel" maxLength={40} defaultValue={contact?.phone} placeholder="03-0000-0000" className={inputClass} />}</Field>
          <Field label="携帯電話（任意）">{(p) => <input {...p} name="mobile" type="tel" maxLength={40} defaultValue={contact?.mobile} placeholder="090-0000-0000" className={inputClass} />}</Field>
          {me.isManager && (
            <Field label="担当者">{(p) => <select {...p} name="ownerId" defaultValue={contact?.owner_id ?? me.user.id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>
          )}
          <label className="flex items-center gap-2 self-end pb-2 text-[13px] font-medium text-fu-body">
            <input type="checkbox" name="isPrimary" defaultChecked={contact?.is_primary ?? false} className="size-4 accent-fu-accent" />主担当にする
          </label>
          <CustomFields defs={defs} current={contact?.custom} />
        </div>
        <FormFooter error={error} busy={busy} submit={isEdit ? '保存' : '追加'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ArchiveContact({ contact, onClose, onArchived }: { contact: Contact; onClose: () => void; onArchived: () => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true); setError('');
    try { await api<{ id: string; archived: boolean }>('POST', `/contacts/${contact.id}/archive`, { version: contact.version }); onArchived(); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="担当者をアーカイブ" onClose={onClose}>
      <div className="p-5">
        <h2 className="text-base font-medium tracking-[-0.01em]">「{contact.name}」をアーカイブしますか？</h2>
        <p className="mt-2 text-[13px] leading-5 text-fu-body">{contact.account_name}の担当者一覧と取引先の詳細から見えなくなります。連絡先の閲覧権限がある人だけが操作できます。</p>
        {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
        <Button onClick={onClose}>やめる</Button>
        <Button variant="primary" disabled={busy} onClick={run}>アーカイブする</Button>
      </div>
    </Modal>
  );
}
