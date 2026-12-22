import { Plus } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, api, useData } from '@/lib/api';
import { ago, money } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, SearchBox, Stale, cardClass, formOk, inputClass, table } from '@/ui/kit';
import { AccountDrawer } from './AccountDrawer';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';
import { NobitaTextInput } from '@/ui/NobitaField';

export function Accounts({ rev, changed, say, open }: ViewProps) {
  const { data, error, reload } = useData<Account[]>('/accounts');
  const [text, setText] = useState(''); const [edit, setEdit] = useState<Account | 'new' | null>(null); const [detail, setDetail] = useState<Account | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;
  const t = text.trim().toLowerCase(); const rows = data.filter((a) => !t || `${a.name} ${a.industry} ${a.owner_name}`.toLowerCase().includes(t));
  return (
    <>
      <Stale error={error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <SearchBox label="取引先を探す" placeholder="取引先・業種・担当者" value={text} onChange={setText} />
        <Button onClick={() => setEdit('new')}><Plus />取引先を追加</Button>
      </div>
      {!rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>条件に合う取引先はありません。</Empty></div> : (
        <div className={table.wrap}><table className={cn(table.table, 'min-w-[800px]')}>
          <thead><tr className={table.head}><th className={table.th}>取引先</th><th className={table.th}>担当者</th><th className={cn(table.th, 'text-right')}>進行中の商談</th><th className={cn(table.th, 'text-right')}>金額</th><th className={table.th}>最後の更新</th><th className={table.th}><span className="sr-only">操作</span></th></tr></thead>
          <tbody>{rows.map((a) => (
            <tr key={a.id} className={table.row}>
              <td className={table.td}><button type="button" onClick={() => setDetail(a)} className="text-left font-medium underline-offset-4 hover:underline">{a.name}</button><p className="mt-0.5 text-xs text-fu-muted">{a.industry || '業種未記入'}</p></td>
              <td className={cn(table.td, 'whitespace-nowrap')}><span className="flex items-center gap-2"><Avatar id={a.owner_id} name={a.owner_name} />{a.owner_name}</span></td>
              <td className={cn(table.td, 'text-right whitespace-nowrap tabular-nums')}>{a.stalled_count > 0 && <span className="mr-2"><Badge tone="red">停滞 {a.stalled_count}</Badge></span>}{a.open_count}件</td>
              <td className={cn(table.td, 'text-right font-medium whitespace-nowrap tabular-nums')}>{money(a.open_amount)}</td>
              <td className={cn(table.td, 'whitespace-nowrap text-fu-muted')}>{a.last_touched ? ago(a.last_touched) : 'なし'}</td>
              <td className={cn(table.td, 'text-right')}>{a.can_edit && <Button size="sm" onClick={() => setEdit(a)} aria-label={`${a.name}を編集`}>編集</Button>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {detail && <AccountDrawer accountId={detail.id} open={open} onClose={() => setDetail(null)} onChanged={changed} />}
      {edit && <AccountForm account={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={(name) => { setEdit(null); changed(); say(`「${name}」を保存しました。`); }} />}
    </>
  );
}

export function AccountForm({ account, onClose, onSaved }: { account: Account | null; onClose: () => void; onSaved: (name: string, id: string) => void }) {
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=account');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f); const body: Record<string, unknown> = { name: v.get('name'), industry: v.get('industry'), website: v.get('website'), phone: v.get('phone'), address: v.get('address'), description: v.get('description') };
    const custom = customFromForm(defs, v); if (custom !== undefined) body.custom = custom;
    setBusy(true); setError('');
    try { const r = await (account ? api<{ id: string; name: string }>('PATCH', `/accounts/${account.id}`, { ...body, version: account.version }) : api<{ id: string; name: string }>('POST', '/accounts', body)); onSaved(r.name, r.id); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  const title = account ? '取引先を編集' : '取引先を追加';
  return (
    <Modal label={title} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{title}</h2><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <Field label="取引先名" error="取引先名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} pattern=".*\S.*" defaultValue={account?.name} className={inputClass} />}</Field>
          <Field label="業種（任意）">{(p) => <input {...p} name="industry" maxLength={40} defaultValue={account?.industry} className={inputClass} />}</Field>
          <Field label="Webサイト（任意）">{(p) => <input {...p} name="website" maxLength={300} defaultValue={account?.website} placeholder="https://example.example" className={inputClass} />}</Field>
          <Field label="電話番号（任意）">{(p) => <input {...p} name="phone" maxLength={40} defaultValue={account?.phone} placeholder="03-0000-0000" className={inputClass} />}</Field>
          <div className="sm:col-span-2"><Field label="所在地（任意）">{(p) => <input {...p} name="address" maxLength={300} defaultValue={account?.address} className={inputClass} />}</Field></div>
          <div className="sm:col-span-2"><Field label="説明（任意）">{(p) => <NobitaTextInput {...p} name="description" maxLength={4000} defaultValue={account?.description} placeholder="取引先の説明" minHeight="76px" />}</Field></div>
          <CustomFields defs={defs} current={account?.custom} />
        </div>
        <FormFooter error={error} busy={busy} submit="保存" onCancel={onClose} />
      </form>
    </Modal>
  );
}
