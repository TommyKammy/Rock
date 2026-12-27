import { type FormEvent, useState } from 'react';
import { type Account, api, useData } from '@/lib/api';
import { CloseButton, Field, FormFooter, Modal, formOk, inputClass } from '@/ui/kit';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';
import { NobitaTextInput } from '@/ui/NobitaField';

export function AccountForm({ account, onClose, onSaved }: { account: Account | null; onClose: () => void; onSaved: (name: string, id: string) => void }) {
  const { data: defs } = useData<CustomDef[]>('/custom-fields?objectType=account');
  const { data: allAccounts } = useData<Account[]>('/accounts');
  const initialParentId = account?.parent_account_id ?? '';
  const [parentAccountId, setParentAccountId] = useState(initialParentId);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const body: Record<string, unknown> = { name: v.get('name'), industry: v.get('industry'), website: v.get('website'), phone: v.get('phone'), address: v.get('address'), description: v.get('description') };
    if (!account || parentAccountId !== initialParentId) {
      body.parentAccountId = parentAccountId || null;
    }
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
          <div className="sm:col-span-2"><Field label="親取引先（任意）">{(p) => <select {...p} name="parentAccountId" value={parentAccountId} onChange={(e) => setParentAccountId(e.target.value)} className={inputClass}><option value="">なし（ルート取引先）</option>{(allAccounts ?? []).filter((x) => x.id !== account?.id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}</Field></div>
          <div className="sm:col-span-2"><Field label="説明（任意）">{(p) => <NobitaTextInput {...p} name="description" maxLength={4000} defaultValue={account?.description} placeholder="取引先の説明" minHeight="76px" />}</Field></div>
          <CustomFields defs={defs} current={account?.custom} />
        </div>
        <FormFooter error={error} busy={busy} submit="保存" onCancel={onClose} />
      </form>
    </Modal>
  );
}
