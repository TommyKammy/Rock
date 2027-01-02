import { Mail, Phone, Plus, Smartphone } from 'lucide-react';
import { type FormEvent, useDeferredValue, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, type Me, api, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, SearchBox, Stale, cardClass, formOk, inputClass, selectClass, table } from '@/ui/kit';
import { AccountDrawer } from './AccountDrawer';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';
import { ArchiveToggle, RestoreDialog } from '@/ui/ArchiveControls';

export type Contact = {
  id: string; account_id: string; account_name: string; owner_id: string; owner_name: string;
  name: string; title: string; department: string; email: string; phone: string; mobile: string;
  is_primary: boolean; custom: Record<string, unknown>; version: number; archived_at?: string | null;
  anonymized?: boolean;
};

/** 取引先担当者: searchable by server-side q, filterable by accountId, with create/edit/archive. */
export function Contacts({ me, rev, changed, say, open }: ViewProps) {
  const [text, setText] = useState('');
  const [accountId, setAccountId] = useState('');
  const [archived, setArchived] = useState(false);
  const [restoringTarget, setRestoringTarget] = useState<{ id: string; version: number; anonymized: boolean } | null>(null);
  const [accountDetailId, setAccountDetailId] = useState<string | null>(null);
  const [detailContactId, setDetailContactId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const q = useDeferredValue(text.trim());
  const params = new URLSearchParams();
  if (archived) params.set('archived', '1');
  if (q) params.set('q', q);
  if (accountId) params.set('accountId', accountId);
  const query = params.toString();
  const { data, error, reload } = useData<Contact[]>(`/contacts${query ? `?${query}` : ''}`, { preserveDataAcross: ['q', 'accountId'] });
  const { data: accounts } = useData<Account[]>('/accounts');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);

  const accountList = [...(accounts ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const filtered = Boolean(q || accountId);
  const detailContact = detailContactId ? data?.find((c) => c.id === detailContactId) ?? null : null;
  const restoring = restoringTarget ? data?.find((c) => c.id === restoringTarget.id) ?? null : null;
  useEffect(() => {
    if (!restoringTarget || !data) return;
    if (!restoring || Boolean(restoring.anonymized) !== restoringTarget.anonymized || restoring.version !== restoringTarget.version) {
      setRestoringTarget(null);
      say('対象担当者の状態が更新されたため、復元確認を閉じました。最新の内容を確認してからもう一度お試しください。', true);
    }
  }, [restoringTarget, data, restoring, say]);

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
        <div className="flex flex-wrap items-center gap-2">
          <ArchiveToggle archived={archived} onChange={(v) => { setArchived(v); setRestoringTarget(null); setDetailContactId(null); setAccountDetailId(null); }} />
          <Button variant="primary" onClick={() => setCreating(true)}><Plus />担当者を追加</Button>
        </div>
      </div>
      {!data ? <Loading error={error} /> : !data.length ? (
        <div className={cn(cardClass, 'p-4')}><Empty>{filtered ? (archived ? '条件に合うアーカイブ済みの担当者はいません。' : '条件に合う担当者はいません。') : archived ? 'アーカイブ済みの担当者はいません。' : '閲覧できる担当者がいません。'}</Empty></div>
      ) : (
        <div className={table.wrap}>
          <table className={cn(table.table, 'min-w-[900px]')}>
            <thead>
              <tr className={table.head}>
                <th className={table.th}>氏名・役職</th>
                <th className={table.th}>取引先</th>
                <th className={table.th}>連絡先</th>
                <th className={table.th}>担当営業</th>
                {archived && <th className={cn(table.th, 'text-right')}>操作</th>}
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id} onClick={archived ? undefined : () => setDetailContactId(c.id)} className={cn(table.row, !archived && 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
                  <td className={table.td}>
                    <div className="flex items-center gap-2.5">
                      <Avatar id={c.id} name={c.name} size={28} />
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-1.5 font-medium">{archived ? <span>{c.name}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setDetailContactId(c.id); }} className="text-left underline-offset-4 hover:underline">{c.name}</button>}{c.is_primary && <Badge tone="blue">主担当</Badge>}</p>
                        <p className="mt-0.5 text-xs text-fu-muted">{[c.title, c.department].filter(Boolean).join('・') || '役職・部署未記入'}{archived && c.archived_at ? '・アーカイブ ' + when(c.archived_at) : ''}</p>
                      </div>
                    </div>
                  </td>
                  <td className={cn(table.td, 'whitespace-nowrap')}>
                    {archived ? <span className="font-medium">{c.account_name}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setAccountDetailId(c.account_id); }} className="text-left font-medium underline-offset-4 hover:underline" title="取引先の詳細を開く">{c.account_name}</button>}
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
                  {archived && <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setRestoringTarget({ id: c.id, version: c.version, anonymized: Boolean(c.anonymized) })}>復元</Button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-xs leading-5 text-fu-muted">担当者の連絡先は、担当営業とその上長（自分に見える範囲）だけに表示されます。</p>
      {detailContact && <ContactDrawer contact={detailContact} accounts={accountList} me={me} say={say} onClose={() => setDetailContactId(null)} onChanged={() => { changed(); reload(); }} onOpenAccount={(id) => { setDetailContactId(null); setAccountDetailId(id); }} />}
      {accountDetailId && <AccountDrawer key={accountDetailId} accountId={accountDetailId} refreshKey={rev} open={open} me={me} say={say} onChanged={changed} onClose={() => setAccountDetailId(null)} />}
      {creating && (
        <ContactForm
          contact={null}
          accounts={accountList}
          defaultAccountId={accountId}
          me={me}
          onClose={() => setCreating(false)}
          onSaved={(saved) => { setCreating(false); changed(); say(`「${saved.name}」を追加しました。`); }}
        />
      )}
      {restoring && <RestoreDialog title="担当者" name={restoring.name} version={restoring.version} endpoint={`/contacts/${restoring.id}/restore`} onClose={() => setRestoringTarget(null)} onRestored={() => { const name = restoring.name; setRestoringTarget(null); changed(); reload(); say(`「${name}」を復元しました。`); }} />}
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
  const allowedFields = isEdit ? me.contactUpdateFields : me.contactCreateFields;
  const canField = (f: string) => !allowedFields || allowedFields.includes(f);
  const title = isEdit ? '担当者を編集' : '担当者を追加';
  if (isEdit && contact?.anonymized) {
    return (
      <Modal label="匿名化済みの担当者" onClose={onClose}>
        <div className="p-5">
          <h2 className="text-base font-medium tracking-[-0.01em]">匿名化済みの担当者</h2>
          <p className="mt-2 text-[13px] leading-5 text-fu-body">この担当者は匿名化済みのため編集できません。同じ人物を再び登録する場合は、新しい担当者を作成してください。</p>
        </div>
        <div className="flex items-center justify-end border-t border-fu-line px-5 py-4">
          <Button onClick={onClose}>閉じる</Button>
        </div>
      </Modal>
    );
  }
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation();
    const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const body: Record<string, unknown> = {
      name: String(v.get('name') ?? ''),
      ...(canField('title') ? { title: String(v.get('title') ?? '') } : {}),
      ...(canField('department') ? { department: String(v.get('department') ?? '') } : {}),
      ...(canField('email') ? { email: String(v.get('email') ?? '') } : {}),
      ...(canField('phone') ? { phone: String(v.get('phone') ?? '') } : {}),
      ...(canField('mobile') ? { mobile: String(v.get('mobile') ?? '') } : {}),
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
          {canField('title') && <Field label="役職（任意）">{(p) => <input {...p} name="title" maxLength={60} defaultValue={contact?.title} placeholder="例：部長" className={inputClass} />}</Field>}
          {canField('department') && <Field label="部署（任意）">{(p) => <input {...p} name="department" maxLength={60} defaultValue={contact?.department} placeholder="例：情報システム部" className={inputClass} />}</Field>}
          {canField('email') && <Field label="メールアドレス（任意）" error="メールアドレスの形式が正しくありません。">{(p) => <input {...p} name="email" type="email" maxLength={254} defaultValue={contact?.email} placeholder="name@example.example" className={inputClass} />}</Field>}
          {canField('phone') && <Field label="電話番号（任意）">{(p) => <input {...p} name="phone" type="tel" maxLength={40} defaultValue={contact?.phone} placeholder="03-0000-0000" className={inputClass} />}</Field>}
          {canField('mobile') && <Field label="携帯電話（任意）">{(p) => <input {...p} name="mobile" type="tel" maxLength={40} defaultValue={contact?.mobile} placeholder="090-0000-0000" className={inputClass} />}</Field>}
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

/** Read-only detail panel for one contact, with edit and archive actions integrated. */
function ContactDrawer({ contact, accounts, me, say, onClose, onChanged, onOpenAccount }: {
  contact: Contact; accounts: Account[]; me: Me; say: (m: string, bad?: boolean) => void;
  onClose: () => void; onChanged: () => void; onOpenAccount: (accountId: string) => void;
}) {
  const [current, setCurrent] = useState(contact);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  const [archivingContact, setArchivingContact] = useState<Contact | null>(null);
  useEffect(() => {
    setCurrent(contact);
    if (contact.anonymized) setEditingContact(null);
    if (archivingContact && (contact.version !== archivingContact.version || Boolean(contact.anonymized) !== Boolean(archivingContact.anonymized))) {
      setArchivingContact(null);
      say('対象担当者の状態が更新されたため、アーカイブ確認を閉じました。最新の内容を確認してからもう一度お試しください。', true);
    }
  }, [contact, archivingContact, say]);
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=contact');
  const customRows = (defs ?? []).filter((d) => d.active && current.custom?.[d.key] !== undefined && current.custom?.[d.key] !== '');
  const contactLines = [
    { icon: Mail, label: 'メール', value: current.email },
    { icon: Phone, label: '電話', value: current.phone },
    { icon: Smartphone, label: '携帯電話', value: current.mobile },
  ];
  return (
    <>
      <Modal drawer label={`担当者 ${current.name}`} onClose={onClose}>
        <div className="flex h-full flex-col">
          <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
            <Avatar id={current.id} name={current.name} size={36} />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-fu-muted">取引先</p>
              <button type="button" onClick={() => { onClose(); onOpenAccount(current.account_id); }} className="text-left text-[13px] font-medium underline-offset-4 hover:underline">{current.account_name}</button>
              <h2 className="mt-1 flex flex-wrap items-center gap-2 text-lg leading-6 font-medium tracking-[-0.02em]">{current.name}{current.is_primary && <Badge tone="blue">主担当</Badge>}</h2>
              <p className="mt-1 text-xs text-fu-muted">{[current.title, current.department].filter(Boolean).join('・') || '役職・部署未記入'}</p>
            </div>
            <CloseButton onClick={onClose} />
          </header>
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex flex-wrap gap-2">
              {!current.anonymized && <Button size="sm" onClick={() => setEditingContact(current)}>編集</Button>}
              <Button size="sm" className="text-fu-negative-text" onClick={() => setArchivingContact(current)}>アーカイブ</Button>
            </div>
            {current.anonymized && (
              <p role="note" className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-muted">
                この担当者は匿名化済みのため編集できません。同じ人物を再び登録する場合は、新しい担当者を作成してください。
              </p>
            )}
            <section>
              <h3 className="mb-2 text-sm font-medium">連絡先</h3>
              <dl className="overflow-hidden rounded-fu-md border border-fu-line">
                {contactLines.map(({ icon: Icon, label, value }) => (
                  <div key={label} className="flex items-start gap-3 border-b border-fu-line px-3 py-2.5 last:border-0">
                    <dt className="flex w-24 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Icon className="size-3.5" />{label}</dt>
                    <dd className="min-w-0 flex-1 text-[13px] break-all">{value || <span className="text-fu-muted">未登録</span>}</dd>
                  </div>
                ))}
              </dl>
            </section>
            <section className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5">
              <p className="text-xs text-fu-muted">担当営業</p>
              <p className="mt-1 flex items-center gap-2 text-[13px]"><Avatar id={current.owner_id} name={current.owner_name} />{current.owner_name}</p>
            </section>
            {customRows.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">カスタム項目</h3>
                <dl className="grid grid-cols-2 gap-3 rounded-fu-md border border-fu-line px-3 py-2.5">
                  {customRows.map((d) => { const v = current.custom?.[d.key]; return <div key={d.key}><dt className="text-xs text-fu-muted">{d.label}</dt><dd className="mt-0.5 text-[13px] whitespace-pre-wrap">{typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : String(v)}</dd></div>; })}
                </dl>
              </section>
            )}
            <p className="text-xs leading-5 text-fu-muted">連絡先は、担当営業とその上長（自分に見える範囲）だけに表示されます。</p>
          </div>
        </div>
      </Modal>
      {editingContact && <ContactForm contact={editingContact} accounts={accounts} me={me} onClose={() => setEditingContact(null)} onSaved={(saved) => { setCurrent(saved); setEditingContact(null); onChanged(); say(`「${saved.name}」を保存しました。`); }} />}
      {archivingContact && <ArchiveContact contact={archivingContact} onClose={() => setArchivingContact(null)} onArchived={() => { setArchivingContact(null); say(`「${archivingContact.name}」をアーカイブしました。`); onClose(); onChanged(); }} />}
    </>
  );
}
