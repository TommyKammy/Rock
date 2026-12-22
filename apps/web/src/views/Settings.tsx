import { Download, FileUp, RefreshCw, ShieldCheck, SlidersHorizontal, Users } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { ViewProps } from '@/App';
import { api, currentUser, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, Stale, cardClass, formOk, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import type { CustomDef } from '@/ui/CustomFields';

const OBJECT_LABEL: Record<string, string> = { deal: '商談', account: '取引先', contact: '担当者', lead: 'リード' };
const TYPE_LABEL: Record<string, string> = { text: 'テキスト', textarea: '長文', number: '数値', integer: '整数', date: '日付', boolean: 'はい/いいえ', select: '選択肢' };
const OUTCOME: Record<string, { label: string; tone: 'green' | 'red' | 'yellow' }> = {
  success: { label: '成功', tone: 'green' }, denied: { label: '拒否', tone: 'red' }, failure: { label: '失敗', tone: 'yellow' },
};
type AuditRow = { id: number; occurred_at: string; actor_id: string | null; actor_name: string | null; actor_label: string; action: string; object_type: string; object_id: string; outcome: string; detail: Record<string, unknown> };
type AdminUser = { id: string; name: string; role: string; email: string | null; active: boolean; is_admin: boolean };
type ImportResult = { total: number; imported: number; skipped: number; errors: { row: number; message: string }[] };

export function Settings({ me, rev, changed, say }: ViewProps) {
  const canExport = Boolean(me.capabilities.Deal?.export);
  const canImport = Boolean(me.capabilities.Lead?.import);
  return (
    <div className="space-y-5">
      {(canExport || canImport) && <DataPanel canExport={canExport} canImport={canImport} changed={changed} say={say} />}
      {me.isAdmin ? <AdminPanels rev={rev} changed={changed} say={say} /> : (
        <div className={cn(cardClass, 'p-5')}><p className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4" />管理者向けの設定は表示されていません</p><p className="mt-1 text-[13px] text-fu-muted">カスタム項目の定義、監査ログ、利用者一覧は部長（管理者）だけが開けます。データのCSV出力・リード取込は部長と課長が使えます。</p></div>
      )}
    </div>
  );
}

function DataPanel({ canExport, canImport, changed, say }: { canExport: boolean; canImport: boolean; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [csv, setCsv] = useState(''); const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const download = async (resource: string, label: string) => {
    setBusy('export:' + resource); setError('');
    try {
      const r = await fetch('/api/exports/' + resource, { headers: { 'x-rock-user': currentUser() ?? '' }, credentials: 'include' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j as { error?: string }).error ?? 'CSVを出力できませんでした。'); }
      const blob = await r.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = resource + '.csv'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      say(label + 'のCSVを出力しました。');
    } catch (e) { setError((e as Error).message); say((e as Error).message, true); } finally { setBusy(''); }
  };
  const pick = async (file: File | undefined) => {
    setPreview(null); setResult(null); setError('');
    if (!file) { setCsv(''); setFileName(''); return; }
    if (file.size > 512 * 1024) { setError('CSVは512KB以内にしてください。'); setCsv(''); setFileName(file.name); return; }
    setFileName(file.name); setCsv(await file.text());
  };
  const runImport = async (dryRun: boolean) => {
    if (!csv.trim()) { setError('取り込むCSVファイルを選んでください。'); return; }
    setBusy(dryRun ? 'dry' : 'import'); setError('');
    try {
      const r = await api<ImportResult>('POST', '/imports/leads', { csv, dryRun });
      if (dryRun) { setPreview(r); } else { setResult(r); setPreview(null); changed(); say(r.imported + '件のリードを取り込みました。'); }
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const show = result ?? preview;
  return (
    <section className={cn(cardClass, 'p-5')}>
      <h2 className="text-base font-medium tracking-[-0.01em]">データの入出力（CSV）</h2>
      <p className="mt-1 text-[13px] text-fu-muted">出力には、あなたが今見られる範囲のデータだけが入ります。出力・取込は監査ログに記録されます。</p>
      {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-[13px] text-fu-negative-text">{error}</p>}
      {canExport && (
        <div className="mt-4">
          <h3 className="text-sm font-medium">エクスポート</h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {([['deals', '商談'], ['accounts', '取引先'], ['contacts', '担当者'], ['leads', 'リード']] as const).map(([res, label]) => (
              <Button key={res} size="sm" disabled={Boolean(busy)} onClick={() => void download(res, label)}><Download className="size-3.5" />{label}</Button>
            ))}
          </div>
        </div>
      )}
      {canImport && (
        <div className="mt-5 border-t border-fu-line pt-4">
          <h3 className="flex items-center gap-2 text-sm font-medium"><FileUp className="size-4" />リードのCSV取込</h3>
          <p className="mt-1 text-xs text-fu-muted">ヘッダー: companyName, contactName, title, email, phone, source, status, estimatedAmount, notes（companyNameのみ必須）。メールまたは会社名＋担当者名が既存リードと重複する行は取り込まずに報告します。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-fu-full border border-fu-line-strong bg-fu-surface px-3 py-1.5 text-xs font-medium hover:bg-fu-hover">
              <FileUp className="size-3.5" />CSVファイルを選ぶ<input type="file" accept=".csv,text/csv,text/plain" className="sr-only" onChange={(e) => void pick(e.target.files?.[0])} />
            </label>
            {fileName && <span className="text-xs text-fu-muted">{fileName}{csv ? '（' + new Blob([csv]).size.toLocaleString('ja-JP') + ' バイト）' : ''}</span>}
            <Button size="sm" disabled={Boolean(busy) || !csv} onClick={() => void runImport(true)}>{busy === 'dry' ? '確認中…' : '取込内容を確認'}</Button>
            {preview && <Button size="sm" variant="primary" disabled={Boolean(busy) || preview.imported === 0} onClick={() => void runImport(false)}>{busy === 'import' ? '取込中…' : 'この内容で取り込む（' + preview.imported + '件）'}</Button>}
          </div>
          {show && (
            <div className="mt-3 rounded-fu-md border border-fu-line bg-fu-sunken p-3 text-[13px]">
              <p>{result ? '取り込み結果' : '確認結果（まだ取り込んでいません）'}：全{show.total}行・取り込{result ? show.imported : '可能 ' + show.imported}件・スキップ{show.skipped}件</p>
              {show.errors.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-fu-negative-text">{show.errors.map((e) => <li key={e.row}>{e.row}行目：{e.message}</li>)}</ul>}
              {result && result.errors.length > 0 && <p className="mt-1 text-xs text-fu-muted">不正な行は取り込まず、残りの有効な行だけを取り込みました。</p>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function AdminPanels({ rev, changed, say }: { rev: number; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  return (<>
    <CustomFieldsPanel rev={rev} changed={changed} say={say} />
    <AuditPanel rev={rev} />
    <UsersPanel rev={rev} />
  </>);
}

function CustomFieldsPanel({ rev, changed, say }: { rev: number; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<CustomDef[]>('/custom-fields');
  const [edit, setEdit] = useState<CustomDef | 'new' | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  const toggle = async (def: CustomDef) => {
    try { await api('PATCH', '/custom-fields/' + def.id, { revision: def.revision, active: !def.active }); await reload(); changed(); say('カスタム項目「' + def.label + '」を' + (def.active ? '無効にしました。' : '有効にしました。')); }
    catch (e) { say((e as Error).message, true); }
  };
  return (
    <section className={cn(cardClass, 'p-5')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="flex items-center gap-2 text-base font-medium tracking-[-0.01em]"><SlidersHorizontal className="size-4" />カスタム項目</h2><p className="mt-1 text-[13px] text-fu-muted">商談・取引先・担当者・リードに、定義した項目だけを追加できます。キーと種類は作成後に変えられません。無効にしても保存済みの値は残ります。</p></div>
        <div className="flex gap-2"><Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button><Button size="sm" variant="primary" onClick={() => setEdit('new')}>＋ 項目を追加</Button></div>
      </div>
      {error && <Stale error={error} />}
      {!data ? <Loading /> : data.length === 0 ? <div className="mt-4"><Empty>カスタム項目はまだありません。</Empty></div> : (
        <div className={cn(table.wrap, 'mt-4')}><table className={cn(table.table, 'min-w-[760px]')}>
          <thead><tr className={table.head}><th className={table.th}>対象</th><th className={table.th}>項目</th><th className={table.th}>キー</th><th className={table.th}>種類</th><th className={table.th}>必須</th><th className={table.th}>状態</th><th className={table.th}>並び</th><th className={table.th}><span className="sr-only">操作</span></th></tr></thead>
          <tbody>{data.map((d) => (<tr key={d.id} className={table.row}>
            <td className={table.td}><Badge tone="plain">{OBJECT_LABEL[d.object_type] ?? d.object_type}</Badge></td>
            <td className={cn(table.td, 'font-medium')}>{d.label}{d.type === 'select' && <p className="mt-0.5 text-xs font-normal text-fu-muted">{d.options.join(' / ')}</p>}</td>
            <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{d.key}</td>
            <td className={table.td}>{TYPE_LABEL[d.type] ?? d.type}</td>
            <td className={table.td}>{d.required ? '必須' : '任意'}</td>
            <td className={table.td}>{d.active ? <Badge tone="green">有効</Badge> : <Badge tone="plain">無効</Badge>}</td>
            <td className={cn(table.td, 'tabular-nums')}>{d.sort}</td>
            <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setEdit(d)}>編集</Button> <Button size="sm" onClick={() => void toggle(d)}>{d.active ? '無効化' : '有効化'}</Button></td>
          </tr>))}</tbody>
        </table></div>
      )}
      {edit && <CustomFieldForm def={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={async (d, verb) => { setEdit(null); await reload(); changed(); say('カスタム項目「' + (d.label ?? '') + '」を' + verb + 'ました。'); }} />}
    </section>
  );
}

function CustomFieldForm({ def, onClose, onSaved }: { def: CustomDef | null; onClose: () => void; onSaved: (d: Partial<CustomDef>, verb: string) => void | Promise<void> }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [type, setType] = useState<string>(def?.type ?? 'text');
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f);
    const options = String(v.get('options') ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const required = v.get('required') === 'on'; const sort = Number(v.get('sort') || 0); const active = def ? v.get('active') === 'on' : true;
    setBusy(true); setError('');
    try {
      if (def) { await api('PATCH', '/custom-fields/' + def.id, { revision: def.revision, label: String(v.get('label')), ...(def.type === 'select' ? { options } : {}), required, active, sort }); await onSaved({ label: String(v.get('label')) }, '更新し'); }
      else { const d = await api<CustomDef>('POST', '/custom-fields', { objectType: String(v.get('objectType')), key: String(v.get('key')), label: String(v.get('label')), type: String(v.get('type')), ...(type === 'select' ? { options } : {}), required, sort, active: true }); await onSaved(d, '作成し'); }
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label={def ? 'カスタム項目を編集' : 'カスタム項目を追加'} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{def ? 'カスタム項目を編集' : 'カスタム項目を追加'}</h2><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          {!def && <Field label="対象">{(p) => <select {...p} name="objectType" defaultValue="deal" className={inputClass}>{Object.entries(OBJECT_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>}</Field>}
          {!def && <Field label="キー（英小文字で始まり英数字と_）" error="a で始まり英小文字・数字・_のみ、40文字まで。">{(p) => <input {...p} name="key" required maxLength={40} pattern="[a-z][a-z0-9_]{0,39}" placeholder="例: competitor" className={inputClass} />}</Field>}
          {!def && <Field label="種類">{(p) => <select {...p} name="type" value={type} onChange={(e) => setType(e.target.value)} className={inputClass}>{Object.entries(TYPE_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>}</Field>}
          <div className={def ? 'sm:col-span-2' : ''}><Field label="表示名" error="表示名を入力してください。">{(p) => <input {...p} name="label" required maxLength={60} pattern=".*\S.*" defaultValue={def?.label} placeholder="例: 競合" className={inputClass} />}</Field></div>
          {type === 'select' && <div className="sm:col-span-2"><Field label="選択肢（1行に1つ、1〜50件）">{(p) => <textarea {...p} name="options" rows={4} defaultValue={def?.options?.join('\n')} placeholder="例: 予算確保\n稟議中\n決裁済み" className={cn(inputClass, 'block h-auto resize-y py-2 leading-5')} />}</Field></div>}
          <Field label="並び順（小さいほど上）">{(p) => <input {...p} name="sort" type="number" step={1} defaultValue={def?.sort ?? 0} className={inputClass} />}</Field>
          {def && <div className="flex items-end gap-5 pb-2 sm:col-span-2"><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="required" defaultChecked={def.required} />必須にする</label><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={def.active} />有効にする</label></div>}
          {!def && <div className="flex items-end pb-2 sm:col-span-2"><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="required" />必須にする</label></div>}
        </div>
        <FormFooter error={error} busy={busy} submit="保存" onCancel={onClose} />
      </form>
    </Modal>
  );
}

function AuditPanel({ rev }: { rev: number }) {
  const [outcome, setOutcome] = useState('');
  const { data, error, reload } = useData<AuditRow[]>('/audit?limit=100' + (outcome ? '&outcome=' + outcome : ''));
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  return (
    <section className={cn(cardClass, 'p-5')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="flex items-center gap-2 text-base font-medium tracking-[-0.01em]"><ShieldCheck className="size-4" />監査ログ</h2><p className="mt-1 text-[13px] text-fu-muted">更新・拒否・ログイン・取込などを新しい順に最大100件表示します。金額や入力値そのものは記録しません。</p></div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="結果で絞り込む" value={outcome} onChange={(e) => setOutcome(e.target.value)} className={selectClass}><option value="">すべての結果</option><option value="success">成功</option><option value="denied">拒否</option><option value="failure">失敗</option></select>
          <Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button>
        </div>
      </div>
      {error && <Stale error={error} />}
      {!data ? <Loading /> : data.length === 0 ? <div className="mt-4"><Empty>条件に合う監査イベントはありません。</Empty></div> : (
        <div className={cn(table.wrap, 'mt-4')}><table className={cn(table.table, 'min-w-[820px]')}>
          <thead><tr className={table.head}><th className={table.th}>時刻</th><th className={table.th}>実行者</th><th className={table.th}>操作</th><th className={table.th}>対象</th><th className={table.th}>結果</th><th className={table.th}>補足</th></tr></thead>
          <tbody>{data.map((a) => { const o = OUTCOME[a.outcome] ?? { label: a.outcome, tone: 'plain' as const }; const detail = a.detail && Object.keys(a.detail).length ? JSON.stringify(a.detail) : ''; return (
            <tr key={a.id} className={table.td}>
              <td className={cn(table.td, 'whitespace-nowrap text-xs text-fu-muted')}>{when(a.occurred_at)}</td>
              <td className={cn(table.td, 'whitespace-nowrap')}>{a.actor_name ?? (a.actor_label || 'システム')}</td>
              <td className={cn(table.td, 'font-mono text-xs')}>{a.action}</td>
              <td className={cn(table.td, 'text-xs text-fu-muted')}>{a.object_type}{a.object_id ? ' ' + a.object_id.slice(0, 8) : ''}</td>
              <td className={table.td}><Badge tone={o.tone}>{o.label}</Badge></td>
              <td className={cn(table.td, 'max-w-[300px] break-all font-mono text-[11px] text-fu-muted')}>{detail}</td>
            </tr>); })}</tbody>
        </table></div>
      )}
    </section>
  );
}

function UsersPanel({ rev }: { rev: number }) {
  const { data, error, reload } = useData<AdminUser[]>('/admin/users');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  return (
    <section className={cn(cardClass, 'p-5')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="flex items-center gap-2 text-base font-medium tracking-[-0.01em]"><Users className="size-4" />利用者とロール</h2><p className="mt-1 text-[13px] text-fu-muted">このテナントの利用者です。ロールと有効状態はSCIMプロビジョニングや監査の確認に使います（この画面からは変更できません）。</p></div>
        <Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button>
      </div>
      {error && <Stale error={error} />}
      {!data ? <Loading /> : (
        <div className={cn(table.wrap, 'mt-4')}><table className={cn(table.table, 'min-w-[620px]')}>
          <thead><tr className={table.head}><th className={table.th}>氏名</th><th className={table.th}>ロール</th><th className={table.th}>メール</th><th className={table.th}>状態</th></tr></thead>
          <tbody>{data.map((u) => (<tr key={u.id} className={table.row}>
            <td className={cn(table.td, 'font-medium')}>{u.name}{u.is_admin && <span className="ml-2"><Badge tone="blue">管理者</Badge></span>}</td>
            <td className={table.td}>{u.role}</td>
            <td className={cn(table.td, 'text-fu-muted')}>{u.email ?? '未設定'}</td>
            <td className={table.td}>{u.active ? <Badge tone="green">有効</Badge> : <Badge tone="red">無効</Badge>}</td>
          </tr>))}</tbody>
        </table></div>
      )}
    </section>
  );
}
