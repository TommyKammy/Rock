import { Building2, CalendarDays, ExternalLink, FileText, Mail, Phone, UsersRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { type Deal, type Me, api } from '@/lib/api';
import { day, money, stageLabel } from '@/lib/format';
import { Avatar, Badge, Button, CloseButton, Empty, Modal, Tile } from '@/ui/kit';
import { DocumentsDialog } from '@/ui/DocumentsDialog';
import { AccountForm } from './AccountForm';
import type { CustomDef } from '@/ui/CustomFields';

type ContactRow = { id: string; name: string; title: string; department: string; email: string; phone: string; mobile: string };
type AccountDetail = {
  id: string; name: string; industry: string; website: string; phone: string; address: string; description: string;
  custom?: Record<string, unknown>; owner_id: string; owner_name: string; version: number; can_edit: boolean;
  created_at: string; updated_at: string; contacts: ContactRow[]; open_count: number; open_amount: number; stalled_count: number;
};

export function AccountDrawer({ accountId, open, onClose, onChanged, me }: { accountId: string; open: (id: string) => void; onClose: () => void; onChanged?: () => void; me?: Me }) {
  const [account, setAccount] = useState<AccountDetail>();
  const [deals, setDeals] = useState<Deal[]>([]);
  const [defs, setDefs] = useState<CustomDef[]>([]);
  const [error, setError] = useState('');
  const [showDocs, setShowDocs] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let live = true;
    Promise.all([api<AccountDetail>('GET', `/accounts/${accountId}`), api<Deal[]>('GET', '/deals').catch(() => [] as Deal[]), api<CustomDef[]>('GET', '/custom-fields?objectType=account').catch(() => [] as CustomDef[])])
      .then(([a, ds, fs]) => { if (!live) return; setAccount(a); setDeals(ds.filter((d) => d.account_id === a.id)); setDefs(fs); setError(''); }, (e) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [accountId, reloadKey]);
  const a = account;
  return (
    <>
    <Modal drawer label={a ? `取引先 ${a.name}` : '取引先'} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <Tile icon={Building2} tone="blue" />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{a?.industry || '業種未記入'}</p>
            <h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{a?.name ?? '読み込んでいます…'}</h2>
            {a && <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-fu-body"><Avatar id={a.owner_id} name={a.owner_name} />{a.owner_name}{a.stalled_count > 0 && <Badge tone="red">停滞 {a.stalled_count}件</Badge>}</p>}
          </div>
          {a?.can_edit && <Button size="sm" onClick={() => setShowEdit(true)}>編集</Button>}
          <Button size="sm" onClick={() => setShowDocs(true)}><FileText className="size-3.5" />議事録</Button>
          <CloseButton onClick={onClose} />
        </header>
        {notice && <p role="status" className="bg-fu-positive-soft px-5 py-2 text-xs text-fu-positive-text">{notice}</p>}
        {error && <p role="alert" className="bg-fu-negative-soft px-5 py-2.5 text-[13px] text-fu-negative-text">{error}</p>}
        {a && !error && (
          <div className="flex-1 overflow-y-auto px-5 py-4">
            <dl className="grid grid-cols-2 gap-3">
              <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2"><dt className="text-xs text-fu-muted">進行中の商談</dt><dd className="mt-0.5 text-sm font-medium tabular-nums">{a.open_count}件・{money(a.open_amount)}</dd></div>
              <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-3"><dt className="text-xs text-fu-muted">基本情報</dt><dd className="mt-0.5 text-xs leading-5 text-fu-body">{a.website && <span className="flex items-center gap-1.5"><ExternalLink className="size-3" />{a.website}</span>}{a.phone && <span className="flex items-center gap-1.5"><Phone className="size-3" />{a.phone}</span>}{a.address && <span>{a.address}</span>}{!a.website && !a.phone && !a.address && <span className="text-fu-muted">未登録</span>}</dd></div>
            </dl>
            {a.description && <p className="mt-3 rounded-fu-md bg-fu-sunken px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap">{a.description}</p>}
            {defs.filter((d) => d.active && a.custom?.[d.key] !== undefined).length > 0 && <dl className="mt-3 grid grid-cols-2 gap-2 rounded-fu-md border border-fu-line px-3 py-2">{defs.filter((d) => d.active && a.custom?.[d.key] !== undefined).map((d) => { const v = a.custom?.[d.key]; return <div key={d.key}><dt className="text-xs text-fu-muted">{d.label}</dt><dd className="mt-0.5 text-[13px]">{typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : String(v)}</dd></div>; })}</dl>}

            <h3 className="mt-5 flex items-center gap-2 text-sm font-medium"><UsersRound className="size-4" />担当者 <span className="text-xs font-normal text-fu-muted">{a.contacts.length}名（自分に見える範囲）</span></h3>
            {a.contacts.length === 0 ? <div className="mt-2"><Empty>この取引先に、あなたが閲覧できる担当者は登録されていません。</Empty></div> : (
              <ul className="mt-2 overflow-hidden rounded-fu-md border border-fu-line">
                {a.contacts.map((c) => (
                  <li key={c.id} className="flex gap-3 border-b border-fu-line px-3 py-2.5 last:border-0">
                    <Avatar id={c.id} name={c.name} size={28} />
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium">{c.name}<span className="ml-2 text-xs font-normal text-fu-muted">{c.title}{c.department ? `・${c.department}` : ''}</span></p>
                      <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-fu-muted">{c.email && <span className="inline-flex items-center gap-1"><Mail className="size-3" />{c.email}</span>}{c.phone && <span className="inline-flex items-center gap-1"><Phone className="size-3" />{c.phone}</span>}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <h3 className="mt-5 flex items-center gap-2 text-sm font-medium"><CalendarDays className="size-4" />この取引先の商談 <span className="text-xs font-normal text-fu-muted">{deals.length}件</span></h3>
            {deals.length === 0 ? <div className="mt-2"><Empty>あなたが見える商談はありません。</Empty></div> : (
              <ul className="mt-2 overflow-hidden rounded-fu-md border border-fu-line">
                {deals.map((d) => (
                  <li key={d.id} className="flex items-center gap-3 border-b border-fu-line px-3 py-2.5 last:border-0">
                    <div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium">{d.name}</p><p className="mt-0.5 text-xs text-fu-muted">{stageLabel(d.stage)}・{money(d.amount)}・期限 {day(d.close_date)}{d.is_stalled ? '・停滞' : ''}</p></div>
                    <Button size="sm" onClick={() => { onClose(); open(d.id); }}>開く</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Modal>
    {showDocs && a && <DocumentsDialog parentType="account" parentId={accountId} me={me} onClose={() => setShowDocs(false)} onChanged={onChanged} />}
    {showEdit && a && <AccountForm account={a as any} onClose={() => setShowEdit(false)} onSaved={(name) => { setShowEdit(false); setReloadKey((x) => x + 1); setNotice(`「${name}」を保存しました。`); onChanged?.(); }} />}
    </>
  );
}
