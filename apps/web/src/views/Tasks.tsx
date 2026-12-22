import { Plus } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Account, type Deal, type Me, api, useData } from '@/lib/api';
import { day, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, SearchBox, Stale, cardClass, formOk, inputClass, selectClass, table, type Tone } from '@/ui/kit';
import { NobitaTextInput } from '@/ui/NobitaField';
import { ArchiveToggle, RestoreDialog } from '@/ui/ArchiveControls';

type TaskKind = 'todo' | 'call' | 'meeting' | 'email';
type TaskStatus = 'open' | 'done';
type TaskPriority = 'low' | 'normal' | 'high';
export type Task = {
  id: string; title: string; kind: TaskKind; status: TaskStatus; priority: TaskPriority; due_date: string | null; notes: string;
  assignee_id: string; assignee_name: string; created_by: string;
  deal_id: string | null; deal_name: string | null; account_id: string | null; account_name: string | null;
  contact_id: string | null; contact_name: string | null; lead_id: string | null; lead_company: string | null;
  completed_at: string | null; version: number; created_at: string; updated_at: string;
  archived_at?: string | null;
};
// Minimal shapes of the other modules' list endpoints, used only to fill the link pickers.
type ContactLite = { id: string; name: string; account_name: string; owner_id: string };
type LeadLite = { id: string; company_name: string; owner_id: string; status: string };

const KIND_LABEL: Record<TaskKind, string> = { todo: 'ToDo', call: '電話', meeting: '打合せ', email: 'メール' };
const KIND_OPTIONS: { id: TaskKind; label: string }[] = [
  { id: 'todo', label: 'ToDo' }, { id: 'call', label: '電話' }, { id: 'meeting', label: '打合せ' }, { id: 'email', label: 'メール' },
];
const PRIORITY_OPTIONS: { id: TaskPriority; label: string; tone: Tone }[] = [
  { id: 'high', label: '高', tone: 'red' }, { id: 'normal', label: '通常', tone: 'plain' }, { id: 'low', label: '低', tone: 'plain' },
];
const priorityMeta = (p: TaskPriority) => PRIORITY_OPTIONS.find((x) => x.id === p) ?? { id: p, label: p, tone: 'plain' as Tone };

/** Today in the sales team's timezone (Asia/Tokyo). due_date is a plain calendar day, so it is compared as text. */
function todayInTokyo(): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return pick('year') + '-' + pick('month') + '-' + pick('day');
}

/** Activities (ToDo / 電話 / 打合せ / メール): my and my team's tasks, filters, create/edit, complete and archive. */
export function Tasks({ me, rev, changed, say }: ViewProps) {
  const [archived, setArchived] = useState(false);
  const [restoring, setRestoring] = useState<Task | null>(null);
  const { data, error, reload } = useData<Task[]>(archived ? '/tasks?archived=1' : '/tasks');
  const [text, setText] = useState(''); const [status, setStatus] = useState(''); const [due, setDue] = useState(''); const [assignee, setAssignee] = useState('');
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<Task | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  if (!data) return <Loading error={error} />;

  const today = todayInTokyo();
  const term = text.trim().toLowerCase();
  const matches = (t: Task, needle: string) => [t.title, t.notes, t.deal_name ?? '', t.account_name ?? '', t.contact_name ?? '', t.lead_company ?? '', t.assignee_name].some((v) => v.toLowerCase().includes(needle));
  const rows = data.filter((t) => {
    if (status && t.status !== status) return false;
    if (assignee && t.assignee_id !== assignee) return false;
    if (due === 'overdue' && !(t.status === 'open' && t.due_date !== null && t.due_date < today)) return false;
    if (due === 'today' && t.due_date !== today) return false;
    if (due === 'upcoming' && !(t.status === 'open' && t.due_date !== null && t.due_date > today)) return false;
    if (term && !matches(t, term)) return false;
    return true;
  });
  const openCount = rows.filter((t) => t.status === 'open').length;
  const overdueCount = rows.filter((t) => t.status === 'open' && t.due_date !== null && t.due_date < today).length;
  const doneCount = rows.filter((t) => t.status === 'done').length;
  const filtered = Boolean(term || status || due || assignee);
  const clearFilters = () => { setText(''); setStatus(''); setDue(''); setAssignee(''); };

  return (
    <>
      <Stale error={error} />
      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <SearchBox label="タスクを探す" placeholder="タイトル・メモ・商談・取引先" value={text} onChange={setText} />
        <select aria-label="状態で絞り込む" value={status} onChange={(e) => setStatus(e.target.value)} className={selectClass}>
          <option value="">状態：すべて</option>
          <option value="open">未完了</option>
          <option value="done">完了</option>
        </select>
        <select aria-label="期限で絞り込む" value={due} onChange={(e) => setDue(e.target.value)} className={selectClass}>
          <option value="">期限：すべて</option>
          <option value="overdue">期限超過</option>
          <option value="today">今日</option>
          <option value="upcoming">今後</option>
        </select>
        {me.team.length > 1 && (
          <select aria-label="担当者で絞り込む" value={assignee} onChange={(e) => setAssignee(e.target.value)} className={cn(selectClass, 'max-w-[220px]')}>
            <option value="">担当：自分とチーム</option>
            {me.team.map((u) => <option key={u.id} value={u.id}>{u.id === me.user.id ? '自分（' + u.name + '）' : u.name}</option>)}
          </select>
        )}
        <div className="ml-auto flex items-center gap-2">
          <ArchiveToggle archived={archived} onChange={(v) => { setArchived(v); setRestoring(null); setDetail(null); }} />
          {filtered && <Button size="sm" onClick={clearFilters}>絞り込みを解除</Button>}
          <Button variant="primary" onClick={() => setCreating(true)}><Plus />タスクを追加</Button>
        </div>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fu-muted">
        <span>未完了 <span className="font-medium text-fu-ink tabular-nums">{openCount}</span>件</span>
        <span className={cn(overdueCount > 0 && 'font-medium text-fu-negative-text')}>期限超過 <span className="tabular-nums">{overdueCount}</span>件</span>
        <span>完了 <span className="font-medium text-fu-ink tabular-nums">{doneCount}</span>件</span>
        {filtered && <span>全{data.length}件のうち {rows.length}件を表示</span>}
      </div>
      {!rows.length ? (
        <div className={cn(cardClass, 'p-4')}>
          <Empty>{archived ? 'アーカイブ済みのタスクはありません。' : data.length ? '条件に合うタスクはありません。' : '閲覧できるタスクはありません。「タスクを追加」から登録できます。'}</Empty>
        </div>
      ) : (
        <div className={table.wrap}>
          <table className={cn(table.table, 'min-w-[980px]')}>
            <thead>
              <tr className={table.head}>
                <th className={table.th}>状態</th>
                <th className={table.th}>タスク</th>
                <th className={table.th}>期限</th>
                <th className={table.th}>担当</th>
                {archived && <th className={cn(table.th, 'text-right')}>操作</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const overdue = t.status === 'open' && t.due_date !== null && t.due_date < today;
                const isToday = t.status === 'open' && t.due_date === today;
                const done = t.status === 'done';
                const pm = priorityMeta(t.priority);
                const links: { label: string; value: string }[] = [];
                if (t.deal_name) links.push({ label: '商談', value: t.deal_name });
                if (t.account_name) links.push({ label: '取引先', value: t.account_name });
                if (t.contact_name) links.push({ label: '先方', value: t.contact_name });
                if (t.lead_company) links.push({ label: 'リード', value: t.lead_company });
                return (
                  <tr key={t.id} onClick={archived ? undefined : () => setDetail(t)} className={cn(table.row, !archived && 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
                    <td className={cn(table.td, 'align-top')}>
                      <div className="flex flex-col items-start gap-1 pt-1">
                        <Badge tone={done ? 'green' : 'blue'}>{done ? '完了' : '未完了'}</Badge>
                      </div>
                    </td>
                    <td className={cn(table.td, 'align-top pt-3 pb-3')}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {archived ? <span className={cn('font-medium', done && 'text-fu-muted')}>{t.title}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setDetail(t); }} className={cn('text-left font-medium underline-offset-4 hover:underline', done && 'text-fu-muted')}>{t.title}</button>}
                        <Badge tone="plain">{KIND_LABEL[t.kind] ?? t.kind}</Badge>
                        {t.priority !== 'normal' && <Badge tone={pm.tone}>{'優先度：' + pm.label}</Badge>}
                      </div>
                      {t.notes && <p className="mt-1 max-w-[420px] truncate text-xs text-fu-muted" title={t.notes}>{t.notes}</p>}
                      {archived && t.archived_at && <p className="mt-1 text-[11px] text-fu-muted">アーカイブ {when(t.archived_at)}</p>}
                      {links.length > 0 && (
                        <p className="mt-1 flex max-w-[460px] flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-fu-muted">
                          {links.map((l) => <span key={l.label} className="whitespace-nowrap">{l.label}：<span className={done ? 'text-fu-muted' : 'text-fu-body'}>{l.value}</span></span>)}
                        </p>
                      )}
                    </td>
                    <td className={cn(table.td, 'align-top pt-3 whitespace-nowrap')}>
                      {t.due_date ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cn('tabular-nums', overdue ? 'font-medium text-fu-negative-text' : done ? 'text-fu-muted' : '')}>{day(t.due_date)}</span>
                          {overdue && <Badge tone="red">期限超過</Badge>}
                          {isToday && <Badge tone="yellow">今日</Badge>}
                        </div>
                      ) : <span className="text-xs text-fu-muted">期限なし</span>}
                      {done && t.completed_at && <p className="mt-0.5 text-[11px] text-fu-muted">{when(t.completed_at)} に完了</p>}
                    </td>
                    <td className={cn(table.td, 'align-top pt-3 whitespace-nowrap')}>
                      <span className="flex items-center gap-2"><Avatar id={t.assignee_id} name={t.assignee_name} />{t.assignee_name}</span>
                    </td>
                    {archived && <td className={cn(table.td, 'align-top pt-3 text-right whitespace-nowrap')}><Button size="sm" onClick={() => setRestoring(t)}>復元</Button></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {detail && <TaskDrawer task={detail} me={me} say={say} changed={changed} onClose={() => setDetail(null)} />}
      {creating && (
        <TaskForm task={null} me={me} onClose={() => setCreating(false)}
          onSaved={(saved) => { setCreating(false); changed(); say('「' + saved.title + '」を追加しました。'); }} />
      )}
      {restoring && <RestoreDialog title="タスク" name={restoring.title} version={restoring.version} endpoint={`/tasks/${restoring.id}/restore`} onClose={() => setRestoring(null)} onRestored={() => { const title = restoring.title; setRestoring(null); changed(); reload(); say('「' + title + '」を復元しました。'); }} />}
    </>
  );
}

/** Create/edit dialog. Only the assignee field is restricted by role; reps never send assigneeId (AccessKit refuses it). */
function TaskForm({ task, me, onClose, onSaved }: { task: Task | null; me: Me; onClose: () => void; onSaved: (task: Task, created: boolean) => void }) {
  const { data: deals } = useData<Deal[]>('/deals');
  const { data: accounts } = useData<Account[]>('/accounts');
  const { data: contacts } = useData<ContactLite[]>('/contacts');
  const { data: leads } = useData<LeadLite[]>('/leads');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<TaskKind>(task?.kind ?? 'todo');
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? 'normal');
  const [assigneeId, setAssigneeId] = useState(task?.assignee_id ?? me.user.id);
  const [dealId, setDealId] = useState(task?.deal_id ?? '');
  const [accountId, setAccountId] = useState(task?.account_id ?? '');
  const [contactId, setContactId] = useState(task?.contact_id ?? '');
  const [leadId, setLeadId] = useState(task?.lead_id ?? '');
  const canAssign = me.team.length > 1 || me.isManager;

  const dealList = [...(deals ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const accountList = [...(accounts ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const contactList = [...(contacts ?? [])].sort((a, b) => (a.account_name + a.name).localeCompare(b.account_name + b.name, 'ja'));
  const leadList = [...(leads ?? [])].sort((a, b) => a.company_name.localeCompare(b.company_name, 'ja'));
  // Keep a currently linked record selectable even before its list arrives (or if it is not in the list endpoint's window).
  const missingDeal = Boolean(task?.deal_id) && !dealList.some((d) => d.id === task!.deal_id);
  const missingAccount = Boolean(task?.account_id) && !accountList.some((a) => a.id === task!.account_id);
  const missingContact = Boolean(task?.contact_id) && !contactList.some((c) => c.id === task!.contact_id);
  const missingLead = Boolean(task?.lead_id) && !leadList.some((l) => l.id === task!.lead_id);
  const missingAssignee = Boolean(task?.assignee_id) && !me.team.some((u) => u.id === task!.assignee_id);

  const pickDeal = (id: string) => {
    setDealId(id);
    const d = dealList.find((x) => x.id === id);
    if (d && accountList.some((a) => a.id === d.account_id)) setAccountId(d.account_id); // convenience: a deal's account comes along
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation();
    const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const body: Record<string, unknown> = {
      title: String(v.get('title') ?? ''), kind, priority,
      dueDate: String(v.get('dueDate') ?? '') || null,
      notes: String(v.get('notes') ?? ''),
      dealId: dealId || null, accountId: accountId || null, contactId: contactId || null, leadId: leadId || null,
    };
    // Managers choose the assignee. Reps omit the key entirely: the server defaults to themselves on create and keeps
    // the current assignee on edit, whereas sending assigneeId (even unchanged) is a layer-1 denial for a rep.
    if (canAssign) body.assigneeId = assigneeId;
    setBusy(true); setError('');
    try {
      const saved = task
        ? await api<Task>('PATCH', '/tasks/' + task.id, { version: task.version, ...body })
        : await api<Task>('POST', '/tasks', body);
      onSaved(saved, !task);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  const title = task ? 'タスクを編集' : 'タスクを追加';
  return (
    <Modal label={title} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{title}</h2><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <div className="sm:col-span-2"><Field label="タイトル" error="タイトルを入力してください（150文字まで）。">{(p) => <input {...p} name="title" required maxLength={150} pattern=".*\S.*" defaultValue={task?.title} autoFocus placeholder="例：見積内容を電話で確認" className={inputClass} />}</Field></div>
          <Field label="種類">{(p) => <select {...p} name="kind" value={kind} onChange={(e) => setKind(e.target.value as TaskKind)} className={inputClass}>{KIND_OPTIONS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select>}</Field>
          <Field label="優先度">{(p) => <select {...p} name="priority" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)} className={inputClass}>{PRIORITY_OPTIONS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select>}</Field>
          <Field label="期限（任意）">{(p) => <input {...p} name="dueDate" type="date" defaultValue={task?.due_date ?? ''} className={inputClass} />}</Field>
          {canAssign ? (
            <Field label="担当者">{(p) => (
              <select {...p} name="assigneeId" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} className={inputClass}>
                {missingAssignee && <option value={task!.assignee_id}>{task!.assignee_name}</option>}
                {me.team.map((u) => <option key={u.id} value={u.id}>{u.id === me.user.id ? '自分（' + u.name + '）' : u.name}</option>)}
              </select>
            )}</Field>
          ) : (
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-[13px] leading-4 font-medium text-fu-body">担当者</span>
              <p className="flex h-9 items-center gap-2 rounded-fu-sm border border-fu-line bg-fu-sunken px-2.5 text-sm text-fu-body"><Avatar id={me.user.id} name={me.user.name} />{me.user.name}<span className="text-xs text-fu-muted">（自分のみ）</span></p>
            </div>
          )}
          <div className="sm:col-span-2"><Field label="メモ（任意）">{(p) => <NobitaTextInput {...p} name="notes" maxLength={2000} defaultValue={task?.notes} placeholder="準備すること、確認したいことなど" minHeight="88px" />}</Field></div>
          <p className="text-xs font-medium text-fu-muted sm:col-span-2">リンク（任意）</p>
          <Field label="商談">{(p) => (
            <select {...p} name="dealId" value={dealId} onChange={(e) => pickDeal(e.target.value)} className={inputClass}>
              <option value="">なし</option>
              {missingDeal && <option value={task!.deal_id!}>{task!.deal_name ?? '現在の商談'}</option>}
              {dealList.map((d) => <option key={d.id} value={d.id}>{d.name + '（' + d.account_name + '）'}</option>)}
            </select>
          )}</Field>
          <Field label="取引先">{(p) => (
            <select {...p} name="accountId" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}>
              <option value="">なし</option>
              {missingAccount && <option value={task!.account_id!}>{task!.account_name ?? '現在の取引先'}</option>}
              {accountList.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}</Field>
          <Field label="先方担当者">{(p) => (
            <select {...p} name="contactId" value={contactId} onChange={(e) => setContactId(e.target.value)} className={inputClass}>
              <option value="">なし</option>
              {missingContact && <option value={task!.contact_id!}>{task!.contact_name ?? '現在の先方担当者'}</option>}
              {contactList.map((c) => <option key={c.id} value={c.id}>{c.name + (c.account_name ? '（' + c.account_name + '）' : '')}</option>)}
            </select>
          )}</Field>
          <Field label="リード">{(p) => (
            <select {...p} name="leadId" value={leadId} onChange={(e) => setLeadId(e.target.value)} className={inputClass}>
              <option value="">なし</option>
              {missingLead && <option value={task!.lead_id!}>{task!.lead_company ?? '現在のリード'}</option>}
              {leadList.map((l) => <option key={l.id} value={l.id}>{l.company_name}</option>)}
            </select>
          )}</Field>
          <p className="text-xs leading-5 text-fu-muted sm:col-span-2">商談・先方担当者・リードは、その担当者が閲覧できるものだけリンクできます。担当者を変えてリンクが見えなくなる場合は保存時にエラーになります。</p>
        </div>
        <FormFooter error={error} busy={busy} submit={task ? '保存' : '追加'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ArchiveDialog({ task, onClose, onDone }: { task: Task; onClose: () => void; onDone: (task: Task) => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const archive = async () => {
    setBusy(true); setError('');
    try {
      await api<{ id: string; archived: boolean }>('POST', '/tasks/' + task.id + '/archive', { version: task.version });
      onDone(task);
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="タスクをアーカイブ" onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">タスクをアーカイブ</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-5">
        <p className="text-sm leading-6 text-fu-body">「{task.title}」をアーカイブしますか？ アーカイブしたタスクは一覧に表示されなくなります。</p>
        {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
        <Button onClick={onClose}>やめる</Button>
        <Button variant="primary" disabled={busy} onClick={archive} className="bg-fu-negative text-fu-accent-ink hover:brightness-110">アーカイブする</Button>
      </div>
    </Modal>
  );
}

/** Detail panel for a task with completion, edit and archive actions integrated. */
function TaskDrawer({ task, me, say, changed, onClose }: { task: Task; me: Me; say: (m: string, bad?: boolean) => void; changed: () => void; onClose: () => void }) {
  const [current, setCurrent] = useState(task);
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [busy, setBusy] = useState(false);
  const today = todayInTokyo();
  const overdue = current.status === 'open' && current.due_date !== null && current.due_date < today;
  const isToday = current.status === 'open' && current.due_date === today;
  const done = current.status === 'done';
  const pm = priorityMeta(current.priority);
  const finish = async () => {
    setBusy(true);
    try {
      const result = await api<Task>('POST', '/tasks/' + current.id + '/complete', { version: current.version });
      setCurrent(result); changed(); say('「' + result.title + '」を完了しました。');
    } catch (x) { say((x as Error).message, true); changed(); } finally { setBusy(false); }
  };
  const links: { label: string; value: string }[] = [];
  if (current.deal_name) links.push({ label: '商談', value: current.deal_name });
  if (current.account_name) links.push({ label: '取引先', value: current.account_name });
  if (current.contact_name) links.push({ label: '先方担当者', value: current.contact_name });
  if (current.lead_company) links.push({ label: 'リード', value: current.lead_company });
  return (
    <>
      <Modal drawer label={`タスク ${current.title}`} onClose={onClose}>
        <div className="flex h-full flex-col">
          <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
            <div className="min-w-0 flex-1">
              <p className="text-xs text-fu-muted">タスク</p>
              <h2 className={cn('text-lg leading-6 font-medium tracking-[-0.02em]', done && 'text-fu-muted')}>{current.title}</h2>
              <div className="mt-2 flex flex-wrap gap-2">
                <Badge tone={done ? 'green' : 'blue'}>{done ? '完了' : '未完了'}</Badge>
                <Badge tone="plain">{KIND_LABEL[current.kind] ?? current.kind}</Badge>
                {current.priority !== 'normal' && <Badge tone={pm.tone}>{'優先度：' + pm.label}</Badge>}
              </div>
            </div>
            <CloseButton onClick={onClose} />
          </header>
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex flex-wrap gap-2">
              {!done && <Button size="sm" variant="primary" disabled={busy} onClick={() => void finish()}>{busy ? '完了中…' : '完了にする'}</Button>}
              <Button size="sm" onClick={() => setEditing(true)}>編集</Button>
              <Button size="sm" className="text-fu-negative-text" onClick={() => setArchiving(true)}>アーカイブ</Button>
            </div>
            <dl className="grid grid-cols-2 gap-3 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-3 text-[13px]">
              <div>
                <dt className="text-xs text-fu-muted">期限</dt>
                <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
                  {current.due_date ? <><span className={cn('tabular-nums', overdue ? 'font-medium text-fu-negative-text' : done ? 'text-fu-muted' : '')}>{day(current.due_date)}</span>{overdue && <Badge tone="red">期限超過</Badge>}{isToday && <Badge tone="yellow">今日</Badge>}</> : <span className="text-fu-muted">期限なし</span>}
                </dd>
              </div>
              <div><dt className="text-xs text-fu-muted">担当</dt><dd className="mt-1 flex items-center gap-2"><Avatar id={current.assignee_id} name={current.assignee_name} />{current.assignee_name}</dd></div>
              {done && current.completed_at && <div className="col-span-2"><dt className="text-xs text-fu-muted">完了日時</dt><dd className="mt-0.5">{when(current.completed_at)}</dd></div>}
            </dl>
            <section>
              <h3 className="mb-2 text-sm font-medium">メモ</h3>
              <p className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-[13px] leading-6 whitespace-pre-wrap">{current.notes || <span className="text-fu-muted">メモなし</span>}</p>
            </section>
            {links.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">リンク</h3>
                <dl className="overflow-hidden rounded-fu-md border border-fu-line">
                  {links.map((l) => <div key={l.label} className="flex items-start gap-3 border-b border-fu-line px-3 py-2.5 last:border-0"><dt className="w-24 shrink-0 text-xs text-fu-muted">{l.label}</dt><dd className="min-w-0 flex-1 text-[13px]">{l.value}</dd></div>)}
                </dl>
              </section>
            )}
          </div>
        </div>
      </Modal>
      {editing && <TaskForm task={current} me={me} onClose={() => setEditing(false)} onSaved={(saved) => { setCurrent(saved); setEditing(false); changed(); say('「' + saved.title + '」を保存しました。'); }} />}
      {archiving && <ArchiveDialog task={current} onClose={() => setArchiving(false)} onDone={(t) => { setArchiving(false); say('「' + t.title + '」をアーカイブしました。'); onClose(); changed(); }} />}
    </>
  );
}
