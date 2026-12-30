import { Plus } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import type { ViewProps } from '@/App';
import { type BillingCycle, type Deal, type Me, type PriceBook, type PriceBookDetail, api, currentUser, useData } from '@/lib/api';
import { money, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, Segments, Stale, cardClass, formOk, inputClass, selectClass, table } from '@/ui/kit';
import { NobitaTextInput } from '@/ui/NobitaField';
import { ArchiveToggle, RestoreDialog } from '@/ui/ArchiveControls';

type ApprovalRow = {
  id: string; quote_id: string; content_revision: number; content_hash?: string; policy_version?: string;
  engine: 'draflow' | 'host'; run_id: string | null; status: string; requested_by: string; requested_by_name?: string;
  requester_name?: string; requested_at: string; decided_by: string | null; decided_by_name?: string | null;
  decider_name?: string | null; decided_at: string | null; decision_note: string; updated_at: string;
  quote_number?: string; quote_title?: string; quote_status?: string; deal_id?: string; deal_name?: string;
  deal_owner_name?: string; price_book_id?: string | null; price_book_name?: string | null;
  subtotal?: number; discount_total?: number; total?: number;
  cost_total?: number | null; cost_total_overflow?: boolean; gross_profit?: number | null; gross_margin_bp?: number | null;
  approval_reasons?: string[];
  tax_rounding?: 'floor' | 'round' | 'ceil'; tax_total?: number; grand_total?: number;
  effective_discount_bp?: number; threshold_bp?: number; line_count?: number; lines?: LineRow[];
  draflow_delivery?: { delivered: boolean; error?: string; outcome?: unknown } | null;
};
type LineRow = {
  id?: string; line_no?: number; product_id: string | null; description: string; quantity: number;
  base_list_unit_price?: number; price_book_unit_price?: number | null;
  list_unit_price: number; min_unit_price?: number | null; unit_price: number; discount_bp: number; gross_amount: number; discount_amount: number; net_amount: number;
  tax_rate_bp?: number; cost_unit_price?: number; billing_cycle?: BillingCycle;
};
type TaxBreakdownRow = { tax_rate_bp: number; taxable_amount: number; tax_amount: number };
type QuoteRow = {
  id: string; deal_id: string; quote_number: string; title: string; status: string; valid_until: string | null; notes: string;
  price_book_id?: string | null; price_book_name?: string | null;
  subtotal: number; discount_total: number; total: number;
  cost_total?: number | null; cost_total_overflow?: boolean; gross_profit?: number | null; gross_margin_bp?: number | null;
  hash_version?: number; approval_reasons?: string[];
  tax_rounding?: 'floor' | 'round' | 'ceil'; tax_total?: number; grand_total?: number; is_adopted?: boolean;
  requires_approval: boolean; threshold_bp?: number; content_revision: number; version: number;
  confirmed_by: string | null; confirmed_at: string | null; created_by: string; created_at: string; updated_at: string;
  deal_name: string; deal_stage?: string; owner_name: string; creator_name: string; linesCount: number; latest_approval: ApprovalRow | null;
  archived_at?: string | null; parent_deal_archived_at?: string | null;
};
type QuoteDetail = QuoteRow & { lines: LineRow[]; approvals: ApprovalRow[]; tax_breakdown?: TaxBreakdownRow[] };
type Product = { id: string; code: string; name: string; category: string; unit: string; unit_price: number; min_unit_price?: number | null; cost_price?: number; default_tax_rate_bp?: number; billing_cycle?: BillingCycle; active: boolean };
type DraftLine = { productId: string; description: string; quantity: string; unitPrice: string; discountPercent: string; taxRatePercent: string; billingCycle: BillingCycle };

const APPROVAL_REASON_LABEL: Record<string, string> = {
  free_form_line: '自由明細',
  discount_threshold: '値引き基準超',
  below_min_price: '最低単価を下回る',
  approval_required: '承認が必要',
  margin_floor: '粗利率下限未満',
};
const BILLING_CYCLE_LABEL: Record<BillingCycle, string> = {
  one_time: '買い切り',
  monthly: '月額',
  annual: '年額',
};

const QUOTE_STATUS: Record<string, { label: string; tone: 'plain' | 'blue' | 'green' | 'red' | 'yellow' }> = {
  draft: { label: '下書き', tone: 'plain' }, pending_approval: { label: '承認待ち', tone: 'yellow' },
  approved: { label: '承認済み', tone: 'blue' }, rejected: { label: '却下', tone: 'red' },
  confirmed: { label: '確定済み', tone: 'green' }, cancelled: { label: '取消済み', tone: 'plain' },
};
const APPROVAL_STATUS: Record<string, { label: string; tone: 'plain' | 'blue' | 'green' | 'red' | 'yellow' }> = {
  pending_dispatch: { label: 'Draflow準備待ち', tone: 'yellow' }, pending: { label: '承認待ち', tone: 'yellow' },
  approved: { label: '承認済み', tone: 'green' }, rejected: { label: '却下', tone: 'red' },
  superseded: { label: '取下げ済み', tone: 'plain' }, failed: { label: '失敗', tone: 'red' },
};
const QuoteStatusBadge = ({ status }: { status: string }) => { const s = QUOTE_STATUS[status] ?? { label: status, tone: 'plain' as const }; return <Badge tone={s.tone}>{s.label}</Badge>; };
const ApprovalStatusBadge = ({ status }: { status: string }) => { const s = APPROVAL_STATUS[status] ?? { label: status, tone: 'plain' as const }; return <Badge tone={s.tone}>{s.label}</Badge>; };
const rateText = (bp: number) => `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 2)}%`;
const effectiveBp = (subtotal: number, discountTotal: number) => (subtotal > 0 ? Math.round((discountTotal * 10000) / subtotal) : 0);
const emptyLine = (): DraftLine => ({ productId: '', description: '', quantity: '1', unitPrice: '', discountPercent: '0', taxRatePercent: '10', billingCycle: 'one_time' });
const TAX_ROUNDING_LABEL: Record<'floor' | 'round' | 'ceil', string> = { floor: '切り捨て', round: '四捨五入', ceil: '切り上げ' };

export function Quotes({ me, rev, changed, say }: ViewProps) {
  const [tab, setTab] = useState<'quotes' | 'approvals'>('quotes');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editing, setEditing] = useState<QuoteDetail | 'new' | null>(null);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [localRev, setLocalRev] = useState(0);
  const [archived, setArchived] = useState(false);
  const [restoring, setRestoring] = useState<QuoteRow | null>(null);
  const [statusFilter, setStatusFilter] = useState('open');
  const quotes = useData<QuoteRow[]>(archived ? '/quotes?archived=1' : '/quotes');
  const canApproveTab = me.isManager || me.isAdmin;
  const refresh = () => { setLocalRev((x) => x + 1); changed(); quotes.reload(); };
  useEffect(() => { if (rev || localRev) quotes.reload(); }, [rev, localRev, quotes.reload]);

  const rows = quotes.data ?? [];
  return (
    <>
      <Stale error={quotes.error} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Segments label="見積と承認" value={tab} onChange={(v) => setTab(v)} options={[
          { id: 'quotes', label: `見積一覧 (${rows.length})` },
          ...(canApproveTab && !archived ? [{ id: 'approvals' as const, label: '承認待ち・承認履歴' }] : []),
        ]} />
        <div className="flex flex-wrap items-center gap-2">
          <ArchiveToggle archived={archived} onChange={(v) => { setArchived(v); setRestoring(null); setDetailId(null); setApprovalId(null); setTab('quotes'); }} />
          <Button variant="primary" onClick={() => setEditing('new')}><Plus />見積を作成</Button>
        </div>
      </div>
      {tab === 'quotes' ? (
        !quotes.data ? <Loading error={quotes.error} /> : !rows.length ? <div className={cn(cardClass, 'p-4')}><Empty>{archived ? 'アーカイブ済みの見積はありません。' : '見積はまだありません。「見積を作成」から始められます。'}</Empty></div> : (
          <div className={table.wrap}>
            <table className={cn(table.table, 'min-w-[900px]')}>
              <thead><tr className={table.head}><th className={table.th}>見積番号・件名</th><th className={table.th}>商談</th><th className={table.th}>担当・作成者</th><th className={cn(table.th, 'text-right')}>値引き率</th><th className={cn(table.th, 'text-right')}>合計</th><th className={table.th}>状態</th><th className={table.th}>最新の承認</th>{archived && <th className={cn(table.th, 'text-right')}>操作</th>}</tr></thead>
              <tbody>{rows.map((q) => (
                <tr key={q.id} onClick={archived ? undefined : () => setDetailId(q.id)} className={cn(table.row, !archived && 'cursor-pointer transition-colors hover:bg-fu-sunken')}>
                  <td className={table.td}>{archived ? <span className="font-medium">{q.quote_number}</span> : <button type="button" onClick={(e) => { e.stopPropagation(); setDetailId(q.id); }} className="text-left font-medium underline-offset-4 hover:underline">{q.quote_number}</button>}<p className="mt-0.5 max-w-[220px] truncate text-xs text-fu-muted">{q.title || '（件名なし）'} · 明細 {q.linesCount} 行{archived && q.archived_at ? ' · アーカイブ ' + when(q.archived_at) : ''}</p>{archived && q.parent_deal_archived_at && <p className="mt-1 text-[11px] font-medium text-fu-warning-text">親商談がアーカイブ中のため復元不可</p>}</td>
                  <td className={cn(table.td, 'whitespace-nowrap')}>{q.deal_name}</td>
                  <td className={cn(table.td, 'whitespace-nowrap text-xs text-fu-body')}>{q.owner_name}<span className="text-fu-muted"> / 作成 {q.creator_name}</span></td>
                  <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{rateText(effectiveBp(q.subtotal, q.discount_total))}<p className="text-[11px] text-fu-muted">{money(q.discount_total)} 値引き</p></td>
                  <td className={cn(table.td, 'text-right font-medium tabular-nums whitespace-nowrap')}>{money(q.grand_total ?? q.total)}{(q.tax_total ?? 0) > 0 && <p className="text-[11px] font-normal text-fu-muted">税抜 {money(q.total)}</p>}</td>
                  <td className={table.td}><div className="flex flex-wrap gap-1"><QuoteStatusBadge status={q.status} />{q.is_adopted && <Badge tone="green">採用見積</Badge>}</div>{q.requires_approval && <p className="mt-1 text-[11px] text-fu-muted">承認必要</p>}</td>
                  <td className={table.td}>{q.latest_approval ? <><ApprovalStatusBadge status={q.latest_approval.status} /><p className="mt-1 text-[11px] text-fu-muted">{q.latest_approval.engine === 'draflow' ? 'Draflow' : 'ホスト'}{q.latest_approval.requested_by_name ? ` · 申請 ${q.latest_approval.requested_by_name}` : ''}</p></> : <span className="text-xs text-fu-muted">なし</span>}</td>
                  {archived && <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setRestoring(q)}>復元</Button></td>}
                </tr>
              ))}</tbody>
            </table>
          </div>
        )
      ) : (
        <ApprovalsPanel me={me} rev={rev} localRev={localRev} statusFilter={statusFilter} onFilter={setStatusFilter} onOpen={setApprovalId} />
      )}
      {detailId && <QuoteDrawer id={detailId} me={me} say={say} onClose={() => setDetailId(null)} onChanged={refresh} onEdit={(d) => { setDetailId(null); setEditing(d); }} />}
      {editing && <QuoteForm me={me} quote={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(id) => { setEditing(null); refresh(); setDetailId(id); say('見積を保存しました。'); }} />}
      {approvalId && <ApprovalDrawer id={approvalId} me={me} say={say} onClose={() => setApprovalId(null)} onChanged={refresh} />}
      {restoring && <RestoreDialog title="見積" name={restoring.quote_number + ' ' + (restoring.title || '（件名なし）')} version={restoring.version} endpoint={`/quotes/${restoring.id}/restore`} onClose={() => setRestoring(null)} onRestored={() => { const label = restoring.quote_number + ' ' + (restoring.title || '（件名なし）'); setRestoring(null); refresh(); say(`「${label}」を復元しました。取消済みのままです。`); }} />}
    </>
  );
}

function ApprovalsPanel({ me, rev, localRev, statusFilter, onFilter, onOpen }: { me: Me; rev: number; localRev: number; statusFilter: string; onFilter: (s: string) => void; onOpen: (id: string) => void }) {
  const approvals = useData<ApprovalRow[]>(`/approvals?status=${statusFilter}`, { preserveDataAcross: ['status'] });
  useEffect(() => { if (rev || localRev) approvals.reload(); }, [rev, localRev, approvals.reload]);
  return <ApprovalQueue me={me} data={approvals.data} error={approvals.error} statusFilter={statusFilter} onFilter={onFilter} onOpen={onOpen} />;
}

function ApprovalQueue({ me, data, error, statusFilter, onFilter, onOpen }: { me: Me; data?: ApprovalRow[]; error?: string; statusFilter: string; onFilter: (s: string) => void; onOpen: (id: string) => void }) {
  return (
    <>
      <Stale error={error} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="text-[13px] text-fu-body">表示<select aria-label="承認の状態" value={statusFilter} onChange={(e) => onFilter(e.target.value)} className={selectClass}>
          <option value="open">未処理（承認待ち）</option><option value="all">すべて</option><option value="approved">承認済み</option><option value="rejected">却下</option><option value="superseded">取下げ済み</option><option value="pending_dispatch">Draflow準備待ち</option>
        </select></label>
        <p className="text-xs text-fu-muted">上長・管理者だけが承認できます。自分の申請は一覧に表示されず、承認もできません。</p>
      </div>
      {!data ? <Loading error={error} /> : !data.length ? <div className={cn(cardClass, 'p-4')}><Empty>条件に合う承認申請はありません。</Empty></div> : (
        <div className="grid gap-3 lg:grid-cols-2">
          {data.map((a) => {
            const own = a.requested_by === me.user.id;
            return (
              <section key={a.id} aria-label={`承認 ${a.quote_number ?? a.id}`} className={cn(cardClass, 'flex flex-col gap-2 p-4')}>
                <div className="flex items-start justify-between gap-2"><div className="min-w-0"><p className="text-xs text-fu-muted">{a.deal_name}{a.deal_owner_name ? ` · 担当 ${a.deal_owner_name}` : ''}</p><h3 className="truncate text-[15px] font-medium">{a.quote_number} {a.quote_title || ''}</h3></div><ApprovalStatusBadge status={a.status} /></div>
                <div className="flex flex-wrap items-center gap-2 text-[13px]">{(a.approval_reasons ?? []).map((r) => <Badge key={r} tone={r === 'discount_threshold' ? 'red' : 'yellow'}>{APPROVAL_REASON_LABEL[r] ?? r}</Badge>)}<Badge tone="plain">値引き {rateText(a.effective_discount_bp ?? 0)}</Badge>{(a.approval_reasons ?? []).includes('discount_threshold') && <span className="text-fu-muted">基準 {rateText(a.threshold_bp ?? 1000)} 超</span>}<span className="font-medium tabular-nums">{money(a.total ?? 0)}</span><span className="text-xs text-fu-muted">（定価 {money(a.subtotal ?? 0)} / 値引き {money(a.discount_total ?? 0)}）</span></div>
                <p className="text-xs text-fu-muted">申請者 {a.requested_by_name ?? a.requester_name ?? '—'} · {when(a.requested_at)} · エンジン {a.engine === 'draflow' ? 'Draflow' : 'ホスト'}{a.line_count !== undefined ? ` · 明細 ${a.line_count} 行` : ''}</p>
                {own && <p className="text-xs font-medium text-fu-warning-text">自分の申請です。承認・却下はできません。</p>}
                <div className="mt-1 flex justify-end"><Button size="sm" onClick={() => onOpen(a.id)}>{a.status === 'pending' || a.status === 'pending_dispatch' ? (own ? '内容を見る' : '確認して判断') : '詳細を見る'}</Button></div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function LinesTable({ lines }: { lines: LineRow[] }) {
  return (
    <div className={cn(table.wrap, 'shadow-none')}>
      <table className={cn(table.table, 'min-w-[760px]')}>
        <thead><tr className={table.head}><th className={table.th}>#</th><th className={table.th}>品目・説明</th><th className={cn(table.th, 'text-right')}>数量</th><th className={cn(table.th, 'text-right')}>定価単価</th><th className={cn(table.th, 'text-right')}>販売単価</th><th className={cn(table.th, 'text-right')}>値引き率</th><th className={cn(table.th, 'text-right')}>税率</th><th className={cn(table.th, 'text-right')}>値引き額</th><th className={cn(table.th, 'text-right')}>実売額</th></tr></thead>
        <tbody>{lines.map((l, i) => (
          <tr key={l.id ?? i} className={table.row}>
            <td className={table.td}>{l.line_no ?? i + 1}</td>
            <td className={table.td}>{l.description}{l.product_id === null && <span className="ml-2"><Badge tone="yellow">自由明細</Badge></span>}</td>
            <td className={cn(table.td, 'text-right tabular-nums')}>{l.quantity}</td>
            <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(l.list_unit_price)}</td>
            <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(l.unit_price)}</td>
            <td className={cn(table.td, 'text-right tabular-nums')}>{rateText(l.discount_bp)}</td>
            <td className={cn(table.td, 'text-right tabular-nums')}>{Math.round((l.tax_rate_bp ?? 0) / 100)}%</td>
            <td className={cn(table.td, 'text-right tabular-nums whitespace-nowrap')}>{money(l.discount_amount)}</td>
            <td className={cn(table.td, 'text-right font-medium tabular-nums whitespace-nowrap')}>{money(l.net_amount)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function QuoteDrawer({ id, me, say, onClose, onChanged, onEdit }: { id: string; me: Me; say: (m: string, bad?: boolean) => void; onClose: () => void; onChanged: () => void; onEdit: (q: QuoteDetail) => void }) {
  const [quote, setQuote] = useState<QuoteDetail>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [note, setNote] = useState('');
  const [showArchive, setShowArchive] = useState(false);
  const load = () => api<QuoteDetail>('GET', `/quotes/${id}`).then(setQuote, (e) => setError((e as Error).message));
  useEffect(() => { void load(); }, [id]);
  const act = async (method: string, path: string, body: unknown, done: string) => {
    setBusy(true); setError('');
    try { const r = await api<QuoteDetail>('POST', path, body); setQuote(r); say(done); onChanged(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  if (!quote) return <Modal drawer label="見積" onClose={onClose}><div className="p-5"><Loading error={error} /><div className="mt-3"><CloseButton onClick={onClose} /></div></div></Modal>;
  const a = quote.latest_approval; const bp = effectiveBp(quote.subtotal, quote.discount_total);
  const threshold = quote.threshold_bp ?? a?.threshold_bp ?? 1000;
  const canManage = me.isManager || me.isAdmin;
  return (
    <>
    <Modal drawer label={`見積 ${quote.quote_number}`} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <div className="min-w-0 flex-1"><p className="text-xs text-fu-muted">{quote.deal_name} · 担当 {quote.owner_name}</p><h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{quote.quote_number} {quote.title}</h2><div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]"><QuoteStatusBadge status={quote.status} />{quote.is_adopted && <Badge tone="green">採用見積</Badge>}<span className="font-medium tabular-nums">{money(quote.grand_total ?? quote.total)}</span><span className="text-fu-muted">税抜 {money(quote.total)} · 税 {money(quote.tax_total ?? 0)} · 値引き {money(quote.discount_total)}（{rateText(bp)} / 基準 {rateText(threshold)}）</span></div></div>
          <CloseButton onClick={onClose} />
        </header>
        {error && <div role="alert" className="bg-fu-negative-soft px-5 py-2 text-[13px] text-fu-negative-text">{error}</div>}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-2 gap-3 text-[13px]">
            <div><p className="text-xs text-fu-muted">有効期限</p><p>{quote.valid_until ?? 'なし'}</p></div>
            <div><p className="text-xs text-fu-muted">作成者 / 更新</p><p>{quote.creator_name} · {when(quote.updated_at)}</p></div>
            <div><p className="text-xs text-fu-muted">適用価格表</p><p>{quote.price_book_name ?? '標準（基準定価）'}</p></div>
            <div><p className="text-xs text-fu-muted">承認理由</p><p className="flex flex-wrap gap-1">{(quote.approval_reasons ?? []).length > 0 ? (quote.approval_reasons ?? []).map((r) => <Badge key={r} tone="yellow">{APPROVAL_REASON_LABEL[r] ?? r}</Badge>) : '承認不要'}</p></div>
            {(quote.cost_total !== undefined || quote.cost_total_overflow) && (
              <div className="col-span-2 grid grid-cols-3 gap-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs">
                <div><p className="text-fu-muted">原価合計</p><p className="mt-0.5 font-medium tabular-nums">{quote.cost_total_overflow ? '上限（1兆円）超過' : money(quote.cost_total ?? 0)}</p></div>
                <div><p className="text-fu-muted">粗利額</p><p className="mt-0.5 font-medium tabular-nums">{quote.cost_total_overflow || quote.gross_profit === null || quote.gross_profit === undefined ? '—' : money(quote.gross_profit)}</p></div>
                <div><p className="text-fu-muted">粗利率</p><p className="mt-0.5 font-medium tabular-nums">{quote.cost_total_overflow || quote.gross_margin_bp === null || quote.gross_margin_bp === undefined ? '—' : rateText(quote.gross_margin_bp)}</p></div>
              </div>
            )}
            <div className="col-span-2"><p className="text-xs text-fu-muted">備考</p><p className="whitespace-pre-wrap">{quote.notes || '—'}</p></div>
            {quote.confirmed_at && <div className="col-span-2"><p className="text-xs text-fu-muted">確定</p><p>{when(quote.confirmed_at)} · バージョン {quote.version} / 内容版 {quote.content_revision}（ハッシュ v{quote.hash_version ?? 1}）</p></div>}
          </div>
          <section><h3 className="mb-2 text-sm font-medium">明細</h3><LinesTable lines={quote.lines} /><div className="mt-2 flex flex-col items-end gap-1 text-[13px] tabular-nums"><div className="flex flex-wrap justify-end gap-4"><span className="text-fu-muted">定価合計 {money(quote.subtotal)}</span><span className="text-fu-muted">値引き合計 −{money(quote.discount_total)}</span><span>税抜合計 {money(quote.total)}</span></div>{(quote.tax_breakdown ?? []).map((b) => <div key={b.tax_rate_bp} className="text-xs text-fu-muted">税率 {Math.round(b.tax_rate_bp / 100)}%（対象 {money(b.taxable_amount)}）: {money(b.tax_amount)}</div>)}<div className="flex flex-wrap justify-end gap-4"><span className="text-fu-muted">消費税（{TAX_ROUNDING_LABEL[quote.tax_rounding ?? 'floor']}）{money(quote.tax_total ?? 0)}</span><span className="font-medium">税込合計 {money(quote.grand_total ?? quote.total)}</span></div></div></section>
          <section><h3 className="mb-2 text-sm font-medium">操作</h3>
            <div className="flex flex-wrap items-center gap-2">
              {canManage && <Button disabled={busy} onClick={() => {
                setBusy(true); setError('');
                const u = currentUser();
                fetch(`/api/quotes/${quote.id}/pdf`, { credentials: 'include', headers: u ? { 'x-rock-user': u } : {} })
                  .then(async (res) => {
                    if (!res.ok) throw new Error('PDFの出力に失敗しました。');
                    const blob = await res.blob();
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${quote.quote_number.replace(/[^A-Za-z0-9._-]/g, '_') || 'quote'}.pdf`;
                    document.body.appendChild(a); a.click(); a.remove();
                    URL.revokeObjectURL(url);
                  })
                  .catch((e) => setError((e as Error).message))
                  .finally(() => setBusy(false));
              }}>PDFダウンロード</Button>}
              {quote.status === 'draft' && <Button onClick={() => onEdit(quote)}>編集する</Button>}
              {quote.status === 'rejected' && <Button onClick={() => onEdit(quote)}>修正して下書きに戻す</Button>}
              {quote.status === 'draft' && quote.requires_approval && <Button variant="primary" disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/submit`, { version: quote.version }, '承認を申請しました。')}>承認を申請</Button>}
              {quote.status === 'draft' && !quote.requires_approval && <Button variant="primary" disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/confirm`, { version: quote.version }, '見積を確定しました。')}>このまま確定</Button>}
              {quote.status === 'approved' && <Button variant="primary" disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/confirm`, { version: quote.version }, '見積を確定しました。')}>確定する</Button>}
              {quote.status === 'confirmed' && !quote.is_adopted && quote.deal_stage !== 'won' && <Button variant="primary" disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/adopt`, { version: quote.version }, '採用見積に設定しました。')}>採用見積にする</Button>}
              {quote.status === 'confirmed' && !quote.is_adopted && quote.deal_stage === 'won' && <span className="text-xs text-fu-muted">受注済みのため採用見積は固定されています。</span>}
              {['pending_approval', 'approved', 'rejected'].includes(quote.status) && <Button disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/withdraw`, { version: quote.version }, '承認を取り下げ、下書きに戻しました。')}>取り下げて下書きに戻す</Button>}
              {canManage && a?.engine === 'draflow' && ['pending_dispatch', 'approved', 'rejected'].includes(a.status) && <Button disabled={busy} onClick={() => void act('POST', `/quotes/${quote.id}/retry-approval`, {}, 'Draflowへ再送しました。')}>Draflowへ再試行</Button>}
              {quote.status === 'cancelled' && <Button className="text-fu-negative-text" disabled={busy} onClick={() => setShowArchive(true)}>アーカイブ</Button>}
              {quote.status === 'draft' && quote.requires_approval && <p className="basis-full text-xs text-fu-muted">値引き率が基準（{rateText(threshold)}）を超えているか、最低単価を下回っているか、自由明細を含むため、上長の承認なしには確定できません。</p>}
              {quote.status === 'pending_approval' && <p className="basis-full text-xs text-fu-muted">上長の承認待ちです。承認・却下は「承認待ち・承認履歴」タブから行います。</p>}
              {quote.status === 'rejected' && <p className="basis-full text-xs text-fu-muted">却下されたため確定できません。内容を修正して下書きに戻し、再申請してください。</p>}
              {quote.status === 'cancelled' && <p className="basis-full text-xs text-fu-muted">取消済みの見積のみアーカイブできます。アーカイブ後も取消済みのまま保持され、アーカイブ済み一覧から復元できます。</p>}
            </div>
          </section>
          <section><h3 className="mb-2 text-sm font-medium">承認履歴</h3>
            {!quote.approvals.length ? <Empty>承認申請はありません。</Empty> : (
              <ul className="space-y-2">{quote.approvals.map((x) => (
                <li key={x.id} className="rounded-fu-md border border-fu-line p-3 text-[13px]">
                  <div className="flex flex-wrap items-center gap-2"><ApprovalStatusBadge status={x.status} /><Badge tone={x.engine === 'draflow' ? 'blue' : 'plain'}>{x.engine === 'draflow' ? 'Draflow' : 'ホスト'}</Badge><span className="text-fu-muted">内容版 {x.content_revision} · 申請 {x.requested_by_name ?? '—'} {when(x.requested_at)}</span></div>
                  {x.decided_at && <p className="mt-1 text-fu-body">判断 {x.decided_by_name ?? '—'} · {when(x.decided_at)}{x.decision_note ? ` — ${x.decision_note}` : ''}</p>}
                  <details className="mt-1 text-xs text-fu-muted"><summary className="cursor-pointer">{x.content_hash || x.policy_version ? '内容ハッシュ・ポリシー・実行ID' : '実行ID'}</summary>{x.content_hash && <p className="mt-1 break-all">hash {x.content_hash}</p>}{x.policy_version && <p className="break-all">policy {x.policy_version}</p>}<p className="break-all">run {x.run_id ?? '未登録'}</p></details>
                </li>
              ))}</ul>
            )}
          </section>
        </div>
      </div>
    </Modal>
    {showArchive && <QuoteArchiveDialog quote={quote} onClose={() => setShowArchive(false)} onArchived={() => { setShowArchive(false); say(`見積 ${quote.quote_number} をアーカイブしました。`); onClose(); onChanged(); }} />}
    </>
  );
}

function QuoteForm({ me, quote, onClose, onSaved }: { me: Me; quote: QuoteDetail | null; onClose: () => void; onSaved: (id: string) => void }) {
  const deals = useData<Deal[]>('/deals');
  const products = useData<Product[]>('/products');
  const priceBooks = useData<PriceBook[]>('/price-books?active=true');
  const [dealId, setDealId] = useState(quote?.deal_id ?? '');
  const [priceBookId, setPriceBookId] = useState(quote?.price_book_id ?? '');
  const [pbPrices, setPbPrices] = useState<Map<string, number>>(new Map());
  const [title, setTitle] = useState(quote?.title ?? '');
  const [validUntil, setValidUntil] = useState(quote?.valid_until ?? '');
  const [notes, setNotes] = useState(quote?.notes ?? '');
  const [taxRounding, setTaxRounding] = useState<'floor' | 'round' | 'ceil'>(quote?.tax_rounding ?? 'floor');
  const [lines, setLines] = useState<DraftLine[]>(() => quote ? quote.lines.map((l) => ({ productId: l.product_id ?? '', description: l.description, quantity: String(l.quantity), unitPrice: String(l.unit_price), discountPercent: String(l.discount_bp / 100), taxRatePercent: String(Math.round((l.tax_rate_bp ?? 0) / 100)), billingCycle: l.billing_cycle ?? 'one_time' })) : [emptyLine()]);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [pbLoading, setPbLoading] = useState(false);
  const [pbError, setPbError] = useState('');
  const productList = products.data ?? [];
  const prevPriceBookIdRef = useRef(priceBookId);
  const productListRef = useRef(productList);
  productListRef.current = productList;
  const repriceLines = (nextPrices: Map<string, number>) => {
    const byId = new Map(productListRef.current.map((p) => [p.id, p]));
    setLines((xs) => xs.map((l) => {
      if (!l.productId) return l;
      const chosen = byId.get(l.productId);
      if (!chosen) return l;
      const pbUnit = nextPrices.get(l.productId);
      return { ...l, unitPrice: pbUnit !== undefined ? String(pbUnit) : String(chosen.unit_price) };
    }));
  };
  useEffect(() => {
    const changed = prevPriceBookIdRef.current !== priceBookId;
    prevPriceBookIdRef.current = priceBookId;
    if (!priceBookId) {
      const empty = new Map<string, number>();
      setPbPrices(empty);
      setPbLoading(false);
      setPbError('');
      if (changed) repriceLines(empty);
      return;
    }
    let live = true;
    setPbLoading(true);
    setPbError('');
    api<PriceBookDetail>('GET', `/price-books/${priceBookId}`).then(
      (d) => {
        if (!live) return;
        const m = new Map<string, number>();
        for (const e of d.entries) if (e.active) m.set(e.product_id, e.unit_price);
        setPbPrices(m);
        if (changed) repriceLines(m);
        setPbError('');
        setPbLoading(false);
      },
      (err) => {
        if (!live) return;
        setPbPrices(new Map<string, number>());
        setPbError(`${(err as Error).message || '価格表の読み込みに失敗しました。'} 価格表を選び直すか「標準（基準定価）」に戻してください。`);
        setPbLoading(false);
      },
    );
    return () => { live = false; };
  }, [priceBookId]);
  const update = (i: number, patch: Partial<DraftLine>) => setLines((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (pbLoading || pbError || !formOk(e.currentTarget)) return;
    const bodyLines = lines.map((l) => {
      const quantity = Number(l.quantity); const dp = l.discountPercent.trim() === '' ? undefined : Number(l.discountPercent);
      const taxRatePercent = Number(l.taxRatePercent);
      if (l.productId) {
        return { productId: l.productId, ...(l.description.trim() ? { description: l.description.trim() } : {}), quantity, ...(l.unitPrice.trim() !== '' ? { unitPrice: Number(l.unitPrice) } : {}), ...(dp !== undefined ? { discountPercent: dp } : {}), taxRatePercent };
      }
      return { productId: null, description: l.description.trim(), quantity, unitPrice: Number(l.unitPrice), ...(dp !== undefined ? { discountPercent: dp } : {}), taxRatePercent, billingCycle: l.billingCycle };
    });
    setBusy(true); setError('');
    try {
      const payload = { ...(quote ? {} : { dealId }), priceBookId: priceBookId || null, title, validUntil: validUntil || null, notes, taxRounding, lines: bodyLines };
      const saved = await (quote ? api<QuoteRow>('PATCH', `/quotes/${quote.id}`, { ...payload, version: quote.version }) : api<QuoteRow>('POST', '/quotes', payload));
      onSaved(saved.id);
    } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  };
  const openDeals = (deals.data ?? []).filter((d) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  return (
    <Modal wide label={quote ? '見積を編集' : '見積を作成'} onClose={onClose}>
      <form noValidate onSubmit={submit} className="flex max-h-[calc(100dvh-24px)] flex-col">
        <div className="flex items-center justify-between border-b border-fu-line px-5 py-4"><div><h2 className="text-base font-medium">{quote ? `見積を編集 ${quote.quote_number}` : '見積を作成'}</h2><p className="mt-1 text-xs text-fu-muted">価格表を適用しても、承認は基準定価との差・商品ごとの最低単価（未設定時は定価）・自由明細の有無で判定されます。</p></div><CloseButton onClick={onClose} /></div>
        <div className="grid gap-3 overflow-y-auto px-5 py-4 sm:grid-cols-2">
          {!quote && <Field label="商談" error="商談を選んでください。">{(p) => <select {...p} value={dealId} onChange={(e) => setDealId(e.target.value)} required className={inputClass}><option value="">選択してください</option>{openDeals.map((d) => <option key={d.id} value={d.id}>{d.name}（{d.account_name}）</option>)}</select>}</Field>}
          <Field label="価格表（任意）">{(p) => <select {...p} value={priceBookId} onChange={(e) => setPriceBookId(e.target.value)} className={inputClass}><option value="">標準（基準定価）</option>{quote?.price_book_id && !(priceBooks.data ?? []).some((pb) => pb.id === quote.price_book_id) && <option value={quote.price_book_id}>{quote.price_book_name ?? '現在の価格表'}（無効）</option>}{(priceBooks.data ?? []).map((pb) => <option key={pb.id} value={pb.id}>{pb.name}（{pb.code}）</option>)}</select>}</Field>
          <Field label="件名（任意）">{(p) => <input {...p} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} className={inputClass} />}</Field>
          <Field label="有効期限（任意）">{(p) => <input {...p} type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} className={inputClass} />}</Field>
          <Field label="消費税端数処理">{(p) => <select {...p} value={taxRounding} onChange={(e) => setTaxRounding(e.target.value as 'floor' | 'round' | 'ceil')} className={inputClass}><option value="floor">切り捨て</option><option value="round">四捨五入</option><option value="ceil">切り上げ</option></select>}</Field>
          <div className="sm:col-span-2"><Field label="備考（任意）">{(p) => <NobitaTextInput {...p} name="notes" value={notes} onChange={setNotes} maxLength={4000} placeholder="見積の備考" minHeight="76px" />}</Field></div>
          <div className="sm:col-span-2">
            <div className="mb-2 flex items-center justify-between"><h3 className="text-sm font-medium">明細</h3><Button size="sm" disabled={pbLoading} onClick={() => setLines((xs) => [...xs, emptyLine()])}><Plus />行を追加</Button></div>
            <div className="space-y-2">{lines.map((l, i) => (
              <div key={i} className="grid grid-cols-12 items-end gap-2 rounded-fu-md border border-fu-line p-2">
                <div className="col-span-12 sm:col-span-4"><label className="text-xs text-fu-muted">商品（空欄は自由明細）<select disabled={pbLoading} value={l.productId} onChange={(e) => {
                  const nextId = e.target.value;
                  const chosen = productList.find((pr) => pr.id === nextId);
                  if (chosen) {
                    const pbUnit = pbPrices.get(nextId);
                    update(i, {
                      productId: nextId,
                      taxRatePercent: String(Math.round((chosen.default_tax_rate_bp ?? 0) / 100)),
                      unitPrice: pbUnit !== undefined ? String(pbUnit) : String(chosen.unit_price),
                      billingCycle: chosen.billing_cycle ?? 'one_time',
                    });
                  } else {
                    update(i, { productId: nextId });
                  }
                }} className={cn(inputClass, 'mt-1')}><option value="">自由明細</option>{productList.map((pr) => <option key={pr.id} value={pr.id}>{pr.code} {pr.name}（{money(pr.unit_price)}{pr.billing_cycle && pr.billing_cycle !== 'one_time' ? `・${BILLING_CYCLE_LABEL[pr.billing_cycle]}` : ''}）</option>)}</select></label></div>
                <div className="col-span-6 sm:col-span-3"><label className="text-xs text-fu-muted">説明{l.productId === '' ? '（必須）' : '（任意）'}<input value={l.description} onChange={(e) => update(i, { description: e.target.value })} maxLength={200} className={cn(inputClass, 'mt-1')} placeholder={l.productId ? '商品名を使用' : '例：特別対応費'} /></label></div>
                <div className="col-span-3 sm:col-span-1"><label className="text-xs text-fu-muted">数量<input type="number" min={1} max={1_000_000} step={1} value={l.quantity} onChange={(e) => update(i, { quantity: e.target.value })} className={cn(inputClass, 'mt-1')} /></label></div>
                <div className="col-span-4 sm:col-span-2"><label className="text-xs text-fu-muted">販売単価（円）<input type="number" min={0} max={1_000_000_000_000} step={1} value={l.unitPrice} onChange={(e) => update(i, { unitPrice: e.target.value })} className={cn(inputClass, 'mt-1')} placeholder={l.productId ? '定価を使用' : '必須'} /></label></div>
                <div className="col-span-4 sm:col-span-1"><label className="text-xs text-fu-muted">値引き%<input type="number" min={0} max={100} step="0.01" value={l.discountPercent} onChange={(e) => update(i, { discountPercent: e.target.value })} className={cn(inputClass, 'mt-1')} /></label></div>
                <div className="col-span-4 sm:col-span-1"><label className="text-xs text-fu-muted">税率<select value={l.taxRatePercent} onChange={(e) => update(i, { taxRatePercent: e.target.value })} className={cn(inputClass, 'mt-1')}><option value="10">10%</option><option value="8">8%</option><option value="0">0%</option></select></label></div>
                <div className="col-span-1 flex justify-end"><Button size="sm" aria-label={`明細${i + 1}を削除`} disabled={lines.length <= 1} onClick={() => setLines((xs) => xs.filter((_, j) => j !== i))}>×</Button></div>
              </div>
            ))}</div>
          </div>
        </div>
        <FormFooter error={error || pbError} busy={busy || pbLoading || Boolean(pbError)} submit={quote ? '変更を保存' : '下書きを作成'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

function ApprovalDrawer({ id, me, say, onClose, onChanged }: { id: string; me: Me; say: (m: string, bad?: boolean) => void; onClose: () => void; onChanged: () => void }) {
  const [approval, setApproval] = useState<ApprovalRow>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [note, setNote] = useState('');
  const load = () => api<ApprovalRow>('GET', `/approvals/${id}`).then(setApproval, (e) => setError((e as Error).message));
  useEffect(() => { void load(); }, [id]);
  if (!approval) return <Modal drawer label="承認申請" onClose={onClose}><div className="p-5"><Loading error={error} /><div className="mt-3"><CloseButton onClick={onClose} /></div></div></Modal>;
  const own = approval.requested_by === me.user.id; const canApprove = (me.isManager || me.isAdmin) && !own && approval.status === 'pending';
  const decide = async (decision: 'approved' | 'rejected') => {
    setBusy(true); setError('');
    try {
      const updated = await api<ApprovalRow>('POST', `/approvals/${id}/decide`, { decision, ...(note.trim() ? { note: note.trim() } : {}) });
      setApproval(updated); onChanged();
      const delivery = updated.draflow_delivery;
      if (updated.engine === 'draflow' && delivery && !delivery.delivered) say(`Rockに${decision === 'approved' ? '承認' : '却下'}を記録しました。Draflowへの配送は未完了です（再試行できます）。`, true);
      else say(decision === 'approved' ? '承認しました。' : '却下しました。');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const bp = approval.effective_discount_bp ?? 0;
  return (
    <Modal drawer label={`承認申請 ${approval.quote_number ?? id}`} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4"><div className="min-w-0 flex-1"><p className="text-xs text-fu-muted">{approval.deal_name} · 担当 {approval.deal_owner_name ?? '—'}</p><h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{approval.quote_number} {approval.quote_title}</h2><div className="mt-2 flex flex-wrap gap-2"><ApprovalStatusBadge status={approval.status} />{(approval.approval_reasons ?? []).map((r) => <Badge key={r} tone={r === 'discount_threshold' ? 'red' : 'yellow'}>{APPROVAL_REASON_LABEL[r] ?? r}</Badge>)}<Badge tone="plain">値引き {rateText(bp)}</Badge><Badge tone="plain">{approval.engine === 'draflow' ? 'Draflow' : 'ホスト'}</Badge></div></div><CloseButton onClick={onClose} /></header>
        {error && <div role="alert" className="bg-fu-negative-soft px-5 py-2 text-[13px] text-fu-negative-text">{error}</div>}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <div><p className="text-xs text-fu-muted">申請者</p><p>{approval.requested_by_name ?? approval.requester_name ?? '—'} · {when(approval.requested_at)}</p></div>
            <div><p className="text-xs text-fu-muted">値引き</p><p>{money(approval.discount_total ?? 0)}（定価 {money(approval.subtotal ?? 0)} → 実売 {money(approval.total ?? 0)}）</p></div>
            <div><p className="text-xs text-fu-muted">承認理由</p><p className="flex flex-wrap gap-1">{(approval.approval_reasons ?? []).length > 0 ? (approval.approval_reasons ?? []).map((r) => <Badge key={r} tone="yellow">{APPROVAL_REASON_LABEL[r] ?? r}</Badge>) : '—'}</p></div>
            <div><p className="text-xs text-fu-muted">基準</p><p>{rateText(approval.threshold_bp ?? 1000)} 超 / 最低単価未満 / 自由明細</p></div>
            <div><p className="text-xs text-fu-muted">判断</p><p>{approval.decided_at ? `${approval.decided_by_name ?? approval.decider_name ?? '—'} · ${when(approval.decided_at)}${approval.decision_note ? ` — ${approval.decision_note}` : ''}` : '未判断'}</p></div>
            {(approval.cost_total !== undefined || approval.cost_total_overflow) && (
              <div className="col-span-2 grid grid-cols-3 gap-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs">
                <div><p className="text-fu-muted">原価合計</p><p className="mt-0.5 font-medium tabular-nums">{approval.cost_total_overflow ? '上限（1兆円）超過' : money(approval.cost_total ?? 0)}</p></div>
                <div><p className="text-fu-muted">粗利額</p><p className="mt-0.5 font-medium tabular-nums">{approval.cost_total_overflow || approval.gross_profit === null || approval.gross_profit === undefined ? '—' : money(approval.gross_profit)}</p></div>
                <div><p className="text-fu-muted">粗利率</p><p className="mt-0.5 font-medium tabular-nums">{approval.cost_total_overflow || approval.gross_margin_bp === null || approval.gross_margin_bp === undefined ? '—' : rateText(approval.gross_margin_bp)}</p></div>
              </div>
            )}
          </div>
          <section><h3 className="mb-2 text-sm font-medium">見積内容（内容版 {approval.content_revision}）</h3><LinesTable lines={approval.lines ?? []} /><div className="mt-2 text-right text-[13px] tabular-nums"><span className="text-fu-muted">定価合計 {money(approval.subtotal ?? 0)} · 値引き合計 −{money(approval.discount_total ?? 0)} · 税抜 {money(approval.total ?? 0)} · 税（{TAX_ROUNDING_LABEL[approval.tax_rounding ?? 'floor']}）{money(approval.tax_total ?? 0)} · </span><span className="font-medium">税込合計 {money(approval.grand_total ?? approval.total ?? 0)}</span></div></section>
          <details className="text-xs text-fu-muted"><summary className="cursor-pointer">{approval.content_hash || approval.policy_version ? '内容ハッシュ・ポリシー・実行ID' : '実行ID'}</summary>{approval.content_hash && <p className="mt-1 break-all">hash {approval.content_hash}</p>}{approval.policy_version && <p className="break-all">policy {approval.policy_version}</p>}<p className="break-all">run {approval.run_id ?? '未登録'}</p></details>
          {own && <p className="rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2 text-[13px] text-fu-warning-text">自分の申請のため、承認・却下はできません。別の上長が判断します。</p>}
          {approval.status === 'pending_dispatch' && <p className="rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2 text-[13px] text-fu-warning-text">Draflowへの登録待ちです。登録が終わるまで承認・却下はできません（上長は一覧の見積詳細から再試行できます）。</p>}
          {approval.status === 'pending' && (me.isManager || me.isAdmin) && !own && (
            <section><h3 className="mb-2 text-sm font-medium">判断</h3><NobitaTextInput ariaLabel="判断コメント" value={note} onChange={setNote} maxLength={2000} placeholder="任意：承認・却下の理由" minHeight="76px" /><div className="mt-2 flex justify-end gap-2"><Button disabled={busy || !note.trim()} onClick={() => void decide('rejected')}>却下する</Button><Button variant="primary" disabled={busy} onClick={() => void decide('approved')}>承認する</Button></div><p className="mt-2 text-xs text-fu-muted">Rockの承認記録・内容ハッシュ・ポリシー版を確認したうえで判断します。Draflowが停止していてもRock側の承認記録は確定し、配送は後から再試行できます。</p></section>
          )}
          {approval.status === 'rejected' && <p className="text-xs text-fu-muted">却下済みです。申請者が内容を修正して下書きに戻し、再申請できます。</p>}
        </div>
      </div>
    </Modal>
  );
}

export default Quotes;

function QuoteArchiveDialog({ quote, onClose, onArchived }: { quote: QuoteDetail; onClose: () => void; onArchived: () => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true); setError('');
    try { await api<{ id: string; archived: boolean }>('POST', '/quotes/' + quote.id + '/archive', { version: quote.version }); onArchived(); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label="見積をアーカイブ" onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">見積をアーカイブ</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-5">
        <p className="text-sm leading-6 text-fu-body">「{quote.quote_number} {quote.title || '（件名なし）'}」をアーカイブしますか？</p>
        <p className="mt-1.5 text-[13px] leading-5 text-fu-muted">アーカイブ済みの見積は通常の一覧・承認履歴に表示されなくなります。内容・明細・承認履歴は保持され、アーカイブ済み一覧から復元できます。復元しても取消済みのままです。</p>
        {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
        <Button onClick={onClose}>やめる</Button>
        <Button variant="primary" disabled={busy} onClick={() => void run()} className="bg-fu-negative text-fu-accent-ink hover:brightness-110">{busy ? 'アーカイブ中…' : 'アーカイブする'}</Button>
      </div>
    </Modal>
  );
}

