import { FileText, Mail, Phone, StickyNote, Users } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type ApiError, type DealDetail, type Me, type Stage, api } from '@/lib/api';
import { STAGES, money, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Field, Modal, Segments, formOk, inputClass } from '@/ui/kit';
import { TimelineFeed } from '@/ui/TimelineFeed';
import { DocumentsDialog } from '@/ui/DocumentsDialog';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';

const NOTE = { note: ['メモ', StickyNote], call: ['電話', Phone], meeting: ['面談', Users], email: ['メール', Mail] } as const;
type ContactRow = { id: string; name: string; title: string; department: string; email: string; phone: string };

export function DealDrawer({ id, me, onClose, changed, say }: { id: string; me: Me; onClose: () => void; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const [deal, setDeal] = useState<DealDetail>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  // Snapshot the form was rendered from. Server refreshes caused by adding a note must not silently move the optimistic-lock version under unsaved edits.
  const [base, setBase] = useState<DealDetail>(); const [commentDraft, setCommentDraft] = useState(false);
  const [fresh, setFresh] = useState(0); // a new key resets the form after a save or a reload
  const [kind, setKind] = useState<keyof typeof NOTE>('note'); const [note, setNote] = useState('');
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  const [feedRev, setFeedRev] = useState(0);
  const [showDocs, setShowDocs] = useState(false);
  const [defs, setDefs] = useState<CustomDef[] | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const load = () => api<DealDetail>('GET', `/deals/${id}`).then((d) => {
    setDeal(d); setBase(d); setFresh((x) => x + 1);
    api<ContactRow[]>('GET', `/contacts?accountId=${d.account_id}`).then(setContacts, () => setContacts([]));
    api<CustomDef[]>('GET', '/custom-fields?objectType=deal').then(setDefs, () => setDefs([]));
  }, (e) => setError(e.message));
  useEffect(() => { void load(); }, []);

  const edits = () => {
    const f = form.current; if (!f || !deal || !base) return {};
    const v = new FormData(f); const out: Record<string, unknown> = {};
    const put = (k: string, now: unknown, was: unknown) => { if (now !== was) out[k] = now; };
    put('name', String(v.get('name')).trim(), base.name); put('amount', Math.round(Number(v.get('amount')) * 10_000), base.amount);
    put('closeDate', v.get('closeDate'), base.close_date); put('nextStep', String(v.get('nextStep')).trim(), base.next_step);
    put('nextStepDueDate', (v.get('nextStepDueDate') || null), base.next_step_due_date);
    put('lostReason', String(v.get('lostReason') ?? '').trim(), base.lost_reason);
    put('primaryContactId', (v.get('primaryContactId') || null), base.primary_contact_id);
    if (base.management_note !== undefined && v.has('managementNote')) put('managementNote', String(v.get('managementNote') ?? '').trim(), base.management_note);
    if (v.get('ownerId')) put('ownerId', v.get('ownerId'), base.owner_id);
    const custom = customFromForm(defs, v);
    if (custom !== undefined) {
      const activeKeys = (defs ?? []).filter((x) => x.active).map((x) => x.key);
      const canonical = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));
      const cleaned = Object.fromEntries(Object.entries(custom).filter(([, val]) => val !== null && val !== ''));
      const baseline = Object.fromEntries(activeKeys.map((k) => [k, base.custom?.[k]]).filter(([, val]) => val !== undefined));
      if (canonical(cleaned) !== canonical(baseline)) out.custom = custom;
    }
    return out;
  };
  const unsaved = () => Object.keys(edits()).length > 0 || note.trim() !== '' || commentDraft;
  const canClose = () => { if (!unsaved()) return true; setError('保存していない内容があります。保存するか、「破棄して閉じる」を押してください。'); return false; };
  const run = async (fn: () => Promise<DealDetail>, done: string, syncBase = true) => {
    setBusy(true); setError('');
    try { const d = await fn(); setDeal(d); if (syncBase) setBase(d); changed(); setFeedRev((x) => x + 1); say(done); return true; }
    catch (e) { setError((e as Error).message + ((e as ApiError).status === 409 ? '（「読み直す」を押すと、入力中の内容は消えます）' : '')); return false; }
    finally { setBusy(false); }
  };
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (!deal || !base || !formOk(e.currentTarget)) return;
    const b = edits(); if (!Object.keys(b).length) { say('変更はありません。'); return; }
    if (await run(() => api('PATCH', `/deals/${id}`, { version: base.version, ...b }), '保存しました。')) setFresh((x) => x + 1);
  };
  const setStage = (stage: Stage) => {
    if (!deal || stage === deal.stage) return;
    if (stage === 'lost') {
      const typed = form.current ? String(new FormData(form.current).get('lostReason') ?? '').trim() : '';
      if (!typed && !deal.lost_reason) { setError('失注にするときは、フォームの「失注理由」を入力してから「失注」を押してください。'); return; }
      const lostReason = typed || deal.lost_reason;
      void run(() => api('PATCH', `/deals/${id}`, { version: deal.version, stage, ...(lostReason ? { lostReason } : {}) }), '失注に移しました。');
      return;
    }
    void run(() => api('PATCH', `/deals/${id}`, { version: deal.version, stage }), `${STAGES.find((s) => s.id === stage)!.label}に移しました。`);
  };
  // A note does not bump the deal version and may return a copy containing someone else's edits. Keep the form baseline untouched.
  const addNote = async (e: FormEvent) => { e.preventDefault(); if (!note.trim()) return; if (await run(() => api('POST', `/deals/${id}/notes`, { kind, body: note }), '記録しました。', false)) setNote(''); };

  return (
    <>
    <Modal drawer label={deal ? `商談 ${deal.name}` : '商談'} onClose={onClose} canClose={canClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{deal?.account_name ?? ' '}</p><h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{deal?.name ?? '読み込んでいます…'}</h2>
            {deal && <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-fu-body"><Avatar id={deal.owner_id} name={deal.owner_name} />{deal.owner_name}<span className="font-medium text-fu-ink">{money(deal.amount)}</span>{deal.is_stalled && <Badge tone="red">{deal.quiet_days}日顧客接点なし</Badge>}{deal.is_overdue && <Badge tone="yellow">完了予定日を超過</Badge>}{deal.is_next_step_overdue && <Badge tone="yellow">次の一手の期限超過</Badge>}<span className="text-xs text-fu-muted">最終顧客接点: {deal.last_contact_at ? when(deal.last_contact_at) : '記録なし'}</span></p>}
          </div>
          <Button size="sm" onClick={() => setShowDocs(true)}><FileText className="size-3.5" />議事録</Button>
          <CloseButton onClick={() => { if (canClose()) onClose(); }} />
        </header>
        {error && <div role="alert" className="flex items-center gap-2 bg-fu-negative-soft px-5 py-2.5 text-[13px] text-fu-negative-text"><span className="flex-1">{error}</span>{deal && error.includes('読み直') && <Button size="sm" onClick={() => { setError(''); void load(); }}>読み直す</Button>}{deal && error.includes('破棄') && <Button size="sm" onClick={onClose}>破棄して閉じる</Button>}</div>}
        {deal && (
          <div className="flex-1 overflow-y-auto px-5 py-4">
            <div role="group" aria-label="ステージ" className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">{STAGES.map((s) => (
              <button key={s.id} type="button" disabled={busy} aria-pressed={deal.stage === s.id} onClick={() => setStage(s.id)} className={cn('h-8 rounded-full border px-1 text-xs font-medium whitespace-nowrap', deal.stage === s.id ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text' : 'border-fu-line-strong bg-fu-surface text-fu-body hover:bg-fu-hover')}>{s.label}</button>
            ))}</div>

            <form onSubmit={addNote} className="mt-5">
              <div className="mb-2 flex items-center justify-between"><h3 className="text-sm font-medium">活動を記録</h3><Segments label="種類" value={kind} onChange={setKind} options={(Object.keys(NOTE) as (keyof typeof NOTE)[]).map((k) => { const [label, Icon] = NOTE[k]; return { id: k, label: <><Icon className="size-3.5" />{label}</> }; })} /></div>
              <textarea aria-label="活動の内容" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={3} placeholder="話した内容や、分かったこと" className={cn(inputClass, 'block h-auto resize-y py-2 leading-5')} />
              <div className="mt-2 flex justify-end"><Button type="submit" disabled={busy || !note.trim()}>記録する</Button></div>
            </form>

            <form key={fresh} ref={form} noValidate onSubmit={save} className="mt-3 grid grid-cols-2 gap-x-3 gap-y-4 border-t border-fu-line pt-4">
              <div className="col-span-2"><Field label="次の一手">{(p) => <input {...p} name="nextStep" maxLength={500} defaultValue={deal.next_step} placeholder="例：木曜に見積の前提を電話で確認" className={inputClass} />}</Field></div>
              <div className="col-span-2"><Field label="次の一手の期限（任意・期限切れは要注意）">{(p) => <input {...p} name="nextStepDueDate" type="date" defaultValue={deal.next_step_due_date ?? ''} className={inputClass} />}</Field></div>
              <Field label="金額（万円）" error="0 以上の数字を入力してください。">{(p) => <input {...p} name="amount" type="number" required min={0} max={100_000_000} step="any" inputMode="decimal" defaultValue={deal.amount / 10_000} className={inputClass} />}</Field>
              <Field label="完了予定日" error="日付を入力してください。">{(p) => <input {...p} name="closeDate" type="date" required defaultValue={deal.close_date} className={inputClass} />}</Field>
              <div className={me.isManager ? '' : 'col-span-2'}><Field label="商談名" error="商談名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} pattern=".*\S.*" defaultValue={deal.name} className={inputClass} />}</Field></div>
              {me.isManager && <Field label="担当者">{(p) => <select {...p} name="ownerId" defaultValue={deal.owner_id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>}
              <div className={me.isManager ? '' : 'col-span-2'}><Field label="主な担当者（任意）">{(p) => <select {...p} name="primaryContactId" defaultValue={deal.primary_contact_id ?? ''} className={inputClass}><option value="">未設定</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? `（${c.title}）` : ''}</option>)}</select>}</Field></div>
              <div className={me.isManager ? '' : 'col-span-2'}><Field label="失注理由（失注のときは必須）">{(p) => <input {...p} name="lostReason" maxLength={500} defaultValue={deal.lost_reason} placeholder="例：競合が価格面で優位だった" className={inputClass} />}</Field></div>
              {deal.management_note !== undefined && <div className="col-span-2"><Field label="上長メモ（上長だけが読み書きできます）">{(p) => <textarea {...p} name="managementNote" rows={2} maxLength={1000} defaultValue={deal.management_note} placeholder="上長向けの内部メモ" className={`${inputClass} block h-auto resize-y py-2 leading-5`} />}</Field></div>}
              <CustomFields defs={defs} current={deal.custom} />
              <div className="col-span-2 flex justify-end"><Button type="submit" variant="primary" disabled={busy}>変更を保存</Button></div>
            </form>

            <h3 className="mt-3 border-t border-fu-line pt-4 text-sm font-medium">活動と経緯</h3>
            <div className="mt-1"><TimelineFeed dealId={id} refreshToken={feedRev} onDraftChange={setCommentDraft} onChanged={() => changed()} /></div>
          </div>
        )}
      </div>
    </Modal>
    {showDocs && deal && <DocumentsDialog parentType="deal" parentId={id} me={me} onClose={() => setShowDocs(false)} onChanged={() => { changed(); setFeedRev((x) => x + 1); }} />}
    </>
  );
}
