import { type FormEvent, useEffect, useState } from 'react';
import { type Account, type DealDetail, type Me, api, useData } from '@/lib/api';
import { OPEN_STAGES } from '@/lib/format';
import { Button, CloseButton, Field, FormFooter, Modal, formOk, inputClass } from '@/ui/kit';
import { AccountForm } from './AccountForm';

export function NewDeal({ me, onClose, onCreated, say }: { me: Me; onClose: () => void; onCreated: (id: string) => void; say: (m: string) => void }) {
  const { data: accounts, reload } = useData<Account[]>('/accounts');
  const [account, setAccount] = useState(''); const [adding, setAdding] = useState(false);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [wanted, setWanted] = useState('');
  useEffect(() => { if (wanted && accounts?.some((a) => a.id === wanted)) { setAccount(wanted); setWanted(''); } }, [accounts, wanted]);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f); setBusy(true); setError('');
    try {
      const d = await api<DealDetail>('POST', '/deals', { name: v.get('name'), accountId: account, amount: Math.round(Number(v.get('amount')) * 10_000), closeDate: v.get('closeDate'), stage: v.get('stage'), nextStep: v.get('nextStep'), nextStepDueDate: v.get('nextStepDueDate') || null, ...(me.isManager ? { ownerId: v.get('ownerId') } : {}) });
      say(`「${d.name}」を追加しました。`); onCreated(d.id);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="商談を追加" onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-start gap-3 px-5 pt-5 pb-4"><div className="flex-1"><h2 className="text-base font-medium tracking-[-0.01em]">商談を追加</h2><p className="mt-1 text-[13px] text-fu-muted">金額や日付は、あとからいつでも直せます。</p></div><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <div className="sm:col-span-2"><Field label="商談名" error="商談名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} pattern=".*\S.*" autoFocus className={inputClass} />}</Field></div>
          <div className="flex items-start gap-2 sm:col-span-2"><div className="min-w-0 flex-1"><Field label="取引先" error="取引先を選んでください。">{(p) => <select {...p} required value={account} onChange={(e) => setAccount(e.target.value)} className={inputClass}><option value="">選んでください</option>{[...(accounts ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ja')).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>}</Field></div><Button className="mt-[22px]" onClick={() => setAdding(true)}>新しい取引先</Button></div>
          <Field label="金額（万円）" error="0 以上の数字を入力してください。">{(p) => <input {...p} name="amount" type="number" required min={0} max={100_000_000} step="any" inputMode="decimal" className={inputClass} />}</Field>
          <Field label="完了予定日" error="日付を入力してください。">{(p) => <input {...p} name="closeDate" type="date" required className={inputClass} />}</Field>
          <Field label="ステージ">{(p) => <select {...p} name="stage" className={inputClass}>{OPEN_STAGES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}</Field>
          {me.isManager && <Field label="担当者">{(p) => <select {...p} name="ownerId" defaultValue={me.user.id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>}
          <div className="sm:col-span-2"><Field label="次の一手（任意）">{(p) => <input {...p} name="nextStep" maxLength={200} className={inputClass} />}</Field></div>
          <div className="sm:col-span-2"><Field label="次の一手の期限（任意）">{(p) => <input {...p} name="nextStepDueDate" type="date" className={inputClass} />}</Field></div>
        </div>
        <FormFooter error={error} busy={busy} submit="追加" onCancel={onClose} />
      </form>
      {adding && <AccountForm account={null} onClose={() => setAdding(false)} onSaved={(_, id) => { setAdding(false); setWanted(id); reload(); }} />}
    </Modal>
  );
}
