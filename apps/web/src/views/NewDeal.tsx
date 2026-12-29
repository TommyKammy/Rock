import { type FormEvent, useEffect, useState } from 'react';
import { type Account, type DealDetail, type Me, api, useData } from '@/lib/api';
import { OPEN_STAGES } from '@/lib/format';
import { Button, CloseButton, Field, FormFooter, Modal, formOk, inputClass } from '@/ui/kit';
import { AccountForm } from './AccountForm';
import type { PipelineConfig } from './PipelineSettingsPanel';

export function NewDeal({ me, onClose, onCreated, say }: { me: Me; onClose: () => void; onCreated: (id: string) => void; say: (m: string) => void }) {
  const { data: accounts, reload } = useData<Account[]>('/accounts');
  const [pipelines, setPipelines] = useState<PipelineConfig[]>([]);
  const [pipelineId, setPipelineId] = useState('');
  const [account, setAccount] = useState(''); const [adding, setAdding] = useState(false);
  const [contacts, setContacts] = useState<{ id: string; name: string; title: string }[]>([]);
  const [primaryContactId, setPrimaryContactId] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [wanted, setWanted] = useState('');
  useEffect(() => { if (wanted && accounts?.some((a) => a.id === wanted)) { setAccount(wanted); setWanted(''); } }, [accounts, wanted]);
  useEffect(() => {
    setPrimaryContactId('');
    setContacts([]);
    if (!account) return;
    let alive = true;
    api<{ id: string; name: string; title: string }[]>('GET', `/contacts?accountId=${encodeURIComponent(account)}`).then(
      (list) => { if (alive) setContacts(list ?? []); },
      () => { if (alive) setContacts([]); },
    );
    return () => { alive = false; };
  }, [account]);
  useEffect(() => {
    let alive = true;
    api<{ items: PipelineConfig[] }>('GET', '/pipelines').then(
      (res) => {
        if (!alive) return;
        const items = res.items ?? [];
        setPipelines(items);
        const def = items.find((p) => p.isDefault) ?? items[0];
        if (def) setPipelineId(def.id);
      },
      () => { if (alive) setPipelines([]); },
    );
    return () => { alive = false; };
  }, []);
  const canPrimaryContact = !me.dealCreateFields || me.dealCreateFields.includes('primary_contact_id');
  const canNextStep = !me.dealCreateFields || me.dealCreateFields.includes('next_step');
  const selectedPipeline = pipelines.find((p) => p.id === pipelineId) ?? null;
  const openStages = selectedPipeline
    ? [...selectedPipeline.stages].filter((s) => s.category === 'open').sort((a, b) => a.sort - b.sort).map((s) => ({ id: s.key, label: s.label }))
    : OPEN_STAGES;
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = e.currentTarget; if (!formOk(f)) return;
    if (selectedPipeline && openStages.length === 0) {
      setError('選択したパイプラインに進行中ステージがありません。管理者に設定を確認してください。');
      return;
    }
    const v = new FormData(f); setBusy(true); setError('');
    const nextStepVal = String(v.get('nextStep') ?? '').trim();
    try {
      const d = await api<DealDetail>('POST', '/deals', { name: v.get('name'), accountId: account, ...(pipelineId ? { pipelineId } : {}), ...(canPrimaryContact && primaryContactId ? { primaryContactId } : {}), amount: Math.round(Number(v.get('amount')) * 10_000), closeDate: v.get('closeDate'), stage: v.get('stage'), ...(canNextStep && nextStepVal ? { nextStep: nextStepVal } : {}), nextStepDueDate: v.get('nextStepDueDate') || null, ...(me.isManager ? { ownerId: v.get('ownerId') } : {}) });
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
          {pipelines.length > 0 && (
            <div className="sm:col-span-2">
              <Field label="パイプライン">
                {(p) => (
                  <select {...p} name="pipelineId" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)} className={inputClass}>
                    {pipelines.map((pl) => <option key={pl.id} value={pl.id}>{pl.name}{pl.isDefault ? '（既定）' : ''}</option>)}
                  </select>
                )}
              </Field>
            </div>
          )}
          <Field label="ステージ">{(p) => <select {...p} name="stage" className={inputClass}>{openStages.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}</Field>
          {canPrimaryContact && contacts.length > 0 && (
            <div className="sm:col-span-2">
              <Field label="主な担当者（任意・移行条件で必須の場合に指定）">
                {(p) => (
                  <select {...p} name="primaryContactId" value={primaryContactId} onChange={(e) => setPrimaryContactId(e.target.value)} className={inputClass}>
                    <option value="">未設定</option>
                    {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? `（${c.title}）` : ''}</option>)}
                  </select>
                )}
              </Field>
            </div>
          )}
          {me.isManager && <Field label="担当者">{(p) => <select {...p} name="ownerId" defaultValue={me.user.id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>}
          {canNextStep && <div className="sm:col-span-2"><Field label="次の一手（任意）">{(p) => <input {...p} name="nextStep" maxLength={200} className={inputClass} />}</Field></div>}
          <div className="sm:col-span-2"><Field label="次の一手の期限（任意）">{(p) => <input {...p} name="nextStepDueDate" type="date" className={inputClass} />}</Field></div>
        </div>
        <FormFooter error={error} busy={busy} submit="追加" onCancel={onClose} />
      </form>
      {adding && <AccountForm account={null} onClose={() => setAdding(false)} onSaved={(_, id) => { setAdding(false); setWanted(id); reload(); }} />}
    </Modal>
  );
}
