import { Building2, CalendarDays, ExternalLink, FileText, Mail, Phone, UsersRound } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, type Deal, type Me, api } from '@/lib/api';
import { day, money, stageLabel } from '@/lib/format';
import { Avatar, Badge, Button, CloseButton, Empty, Modal, Tile } from '@/ui/kit';
import { DocumentsDialog } from '@/ui/DocumentsDialog';
import { AccountHierarchyPanel } from '@/ui/AccountHierarchyPanel';
import { AttachmentsPanel } from '@/ui/AttachmentsPanel';
import { DrawerTabPanel, DrawerTabs } from '@/ui/DrawerTabs';
import { RelationMapPanel } from '@/ui/RelationMapPanel';
import { AccountForm } from './AccountForm';
import type { CustomDef } from '@/ui/CustomFields';
import type { PipelineConfig } from '@/views/PipelineSettingsPanel';

type ContactRow = { id: string; name: string; title?: string; department?: string; email?: string; phone?: string; mobile?: string };

function hasAccountContactDrift(prevRows: ContactRow[], nextRows: ContactRow[]): boolean {
  const nextById = new Map(nextRows.map((c) => [c.id, c]));
  const norm = (key: 'email' | 'title' | 'department' | 'phone' | 'mobile', v: string | undefined) => (
    typeof v === 'string' ? (key === 'email' ? v.trim().toLowerCase() : v.trim()) : undefined
  );
  for (const prev of prevRows) {
    const next = nextById.get(prev.id);
    if (!next) return true;
    if ((prev.name ?? '').trim() !== (next.name ?? '').trim()) return true;
    for (const key of ['email', 'title', 'department', 'phone', 'mobile'] as const) {
      const pVal = norm(key, prev[key]);
      const nVal = norm(key, next[key]);
      if (nVal === undefined && pVal !== undefined && pVal !== '') return true;
      if (nVal !== undefined && pVal !== undefined && pVal !== nVal) return true;
    }
  }
  return false;
}
const CUSTOMER_TYPE_LABEL: Record<string, string> = { prospect: '見込み', customer: '既存顧客', partner: 'パートナー', vendor: '仕入先', other: 'その他' };
const ACCOUNT_STATUS_META: Record<string, { label: string; tone: 'green' | 'yellow' | 'red' | 'plain' }> = {
  active: { label: '取引中', tone: 'green' },
  inactive: { label: '非稼働', tone: 'plain' },
  suspended: { label: '取引停止', tone: 'red' },
};

type AccountDetail = {
  id: string; name: string; industry: string; website: string; phone: string; address: string; description: string;
  account_code?: string; corporate_number?: string; customer_type?: string; account_status?: string;
  billing_address?: string; payment_terms?: string;
  custom?: Record<string, unknown>; owner_id: string; owner_name: string; version: number; can_edit: boolean;
  created_at: string; updated_at: string; contacts: ContactRow[]; open_count: number; open_amount: number; stalled_count: number;
};

export function AccountDrawer({ accountId, refreshKey, open, onClose, onChanged, me, say }: { accountId: string; refreshKey?: number; open: (id: string) => void; onClose: () => void; onChanged?: () => void; me?: Me; say?: (m: string, bad?: boolean) => void }) {
  const [account, setAccount] = useState<AccountDetail>();
  const [deals, setDeals] = useState<Deal[]>([]);
  const [pipelines, setPipelines] = useState<PipelineConfig[]>([]);
  const [defs, setDefs] = useState<CustomDef[]>([]);
  const [contactsInvalidated, setContactsInvalidated] = useState(false);
  const [dealsInvalidated, setDealsInvalidated] = useState(false);
  const [dealsError, setDealsError] = useState('');
  const [summaryInvalidated, setSummaryInvalidated] = useState(false);
  const [resolvedDealStages, setResolvedDealStages] = useState<Record<string, { stage: string; label: string }>>({});
  const [error, setError] = useState('');
  const [showDocs, setShowDocs] = useState(false);
  const [editingAccount, setEditingAccount] = useState<{ account: AccountDetail; epoch: number } | null>(null);
  const [archivingAccount, setArchivingAccount] = useState<{ account: AccountDetail; epoch: number } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [mapRev, setMapRev] = useState(0);
  const [mapInvalidationRev, setMapInvalidationRev] = useState(0);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<'detail' | 'map'>('detail');
  const [mapVisited, setMapVisited] = useState(false);
  const mapVisitedRef = useRef(mapVisited);
  mapVisitedRef.current = mapVisited;
  const lastValidAccountContactsRef = useRef<ContactRow[] | null>(null);
  const [mapDirty, setMapDirty] = useState(false);
  const [mapBusy, setMapBusy] = useState(false);
  const [closeError, setCloseError] = useState('');
  const [pendingCloseIntent, setPendingCloseIntent] = useState<null | { kind: 'close' } | { kind: 'open_deal'; dealId: string } | { kind: 'archive' }>(null);
  const pendingCloseIntentRef = useRef(pendingCloseIntent);
  pendingCloseIntentRef.current = pendingCloseIntent;
  const ignoreNextMapRefreshRef = useRef(false);
  const prevRefreshKeyRef = useRef(refreshKey);
  const accountAccessLostRef = useRef(false);
  const accountEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const resolvedDealStagesRef = useRef(resolvedDealStages);
  resolvedDealStagesRef.current = resolvedDealStages;
  const selectedMapDealIdRef = useRef('');
  const detailTabId = useId();
  const mapTabId = useId();
  const cancelArchiveIntent = () => {
    setArchivingAccount(null);
    if (pendingCloseIntentRef.current?.kind === 'archive') {
      setPendingCloseIntent(null);
      setCloseError('');
    }
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      accountEpochRef.current += 1;
    };
  }, []);
  useEffect(() => {
    setResolvedDealStages({});
    selectedMapDealIdRef.current = '';
    lastValidAccountContactsRef.current = null;
  }, [accountId]);
  useEffect(() => {
    if (mapBusy) {
      setCloseError((cur) => (cur.includes('破棄') ? '' : cur));
      setPendingCloseIntent(null);
    } else {
      setCloseError((cur) => (cur.includes('保存しています') ? '' : cur));
      if (!mapDirty) {
        setCloseError('');
        setPendingCloseIntent(null);
      }
    }
  }, [mapDirty, mapBusy]);
  useEffect(() => {
    if (refreshKey === prevRefreshKeyRef.current) return;
    prevRefreshKeyRef.current = refreshKey;
    if (ignoreNextMapRefreshRef.current) {
      ignoreNextMapRefreshRef.current = false;
      return;
    }
    setMapRev((x) => x + 1);
  }, [refreshKey]);
  const changeTab = (next: 'detail' | 'map') => {
    setTab(next);
    if (next === 'map') setMapVisited(true);
  };
  const canCloseWith = (intent: { kind: 'close' } | { kind: 'open_deal'; dealId: string } | { kind: 'archive' }) => {
    if (mapBusy) {
      setPendingCloseIntent(null);
      setCloseError('人脈マップを保存しています。完了するまでお待ちください。');
      return false;
    }
    if (!mapDirty) {
      setCloseError('');
      setPendingCloseIntent(null);
      return true;
    }
    setPendingCloseIntent(intent);
    setCloseError('人脈マップに保存していない入力があります。保存するか、操作を選んで破棄してください。');
    return false;
  };
  const canClose = () => canCloseWith({ kind: 'close' });
  useEffect(() => {
    let live = true;
    Promise.all([
      api<AccountDetail>('GET', `/accounts/${accountId}`),
      api<Deal[]>('GET', '/deals').then(
        (ds) => ({ ok: true as const, ds }),
        (err) => ({ ok: false as const, message: (err as Error).message || '商談一覧を読み込めませんでした。' }),
      ),
      api<CustomDef[]>('GET', '/custom-fields?objectType=account').catch(() => [] as CustomDef[]),
      api<{ items: PipelineConfig[] }>('GET', '/pipelines').catch(() => ({ items: [] as PipelineConfig[] })),
    ])
      .then(([a, dealsRes, fs, ps]) => {
        if (!live) return;
        accountAccessLostRef.current = false;
        const prevContacts = lastValidAccountContactsRef.current;
        lastValidAccountContactsRef.current = a.contacts;
        if (prevContacts !== null && mapVisitedRef.current && hasAccountContactDrift(prevContacts, a.contacts)) {
          setMapInvalidationRev((x) => x + 1);
        }
        setAccount(a);
        setDefs(fs);
        setPipelines(ps.items ?? []);
        setContactsInvalidated(false);
        setSummaryInvalidated(false);
        if (dealsRes.ok) {
          setDeals(dealsRes.ds.filter((d) => d.account_id === a.id));
          setDealsInvalidated(false);
          setDealsError('');
        } else {
          setDeals([]);
          setDealsInvalidated(true);
          setDealsError(dealsRes.message);
        }
        setError('');
      }, (e) => {
        if (!live) return;
        setContactsInvalidated(true);
        setDealsInvalidated(true);
        setSummaryInvalidated(true);
        cancelArchiveIntent();
        setDealsError('');
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
          accountEpochRef.current += 1;
          accountAccessLostRef.current = true;
          lastValidAccountContactsRef.current = null;
          setAccount(undefined);
          setEditingAccount(null);
          setArchivingAccount(null);
          setShowDocs(false);
          setPendingCloseIntent(null);
          setCloseError('');
          setNotice('');
        }
        setError((e as Error).message);
      });
    return () => { live = false; };
  }, [accountId, reloadKey, refreshKey]);
  const resolveSelectedDealStage = (targetDealId: string) => {
    selectedMapDealIdRef.current = targetDealId;
    if (!targetDealId) return;
    if (deals.some((d) => d.id === targetDealId)) return;
    if (resolvedDealStagesRef.current[targetDealId]) return;
    const reqAccountId = accountId;
    api<{ stage: string; stageLabel: string }>('GET', `/deals/${targetDealId}/checklist`).then(
      (res) => {
        if (!mountedRef.current || accountIdRef.current !== reqAccountId) return;
        if (!res.stage || !res.stageLabel) return;
        setResolvedDealStages((cur) => ({ ...cur, [targetDealId]: { stage: res.stage, label: res.stageLabel } }));
      },
      () => { /* Keep standard stage label fallback if checklist lookup fails. */ },
    );
  };
  const stageLabelOf = (stage: string, targetDealId?: string) => {
    if (targetDealId) {
      const knownDeal = deals.find((d) => d.id === targetDealId);
      if (knownDeal) {
        if (knownDeal.pipeline_id) {
          const p = pipelines.find((x) => x.id === knownDeal.pipeline_id);
          const st = p?.stages.find((s) => s.key === stage);
          if (st?.label) return st.label;
        }
        return stageLabel(stage);
      }
      const resolved = resolvedDealStages[targetDealId];
      if (resolved && resolved.stage === stage) return resolved.label;
      return stageLabel(stage);
    }
    const defaultPipeline = pipelines.find((p) => p.isDefault) ?? pipelines[0];
    const fallbackSt = defaultPipeline?.stages.find((s) => s.key === stage);
    if (fallbackSt?.label) return fallbackSt.label;
    return stageLabel(stage);
  };
  const a = account;
  return (
    <>
    <Modal drawer label={a ? `取引先 ${a.name}` : '取引先'} onClose={onClose} canClose={canClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <Tile icon={Building2} tone="blue" />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{a?.industry || '業種未記入'}</p>
            <h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{a?.name ?? '読み込んでいます…'}</h2>
            {a && <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-fu-body"><Avatar id={a.owner_id} name={a.owner_name} />{a.owner_name}{a.customer_type && <Badge tone="plain">{CUSTOMER_TYPE_LABEL[a.customer_type] ?? a.customer_type}</Badge>}{a.account_status && (() => { const m = ACCOUNT_STATUS_META[a.account_status] ?? { label: a.account_status, tone: 'plain' as const }; return <Badge tone={m.tone}>{m.label}</Badge>; })()}{!summaryInvalidated && a.stalled_count > 0 && <Badge tone="red">停滞 {a.stalled_count}件</Badge>}</p>}
          </div>
          {a?.can_edit && <Button size="sm" onClick={() => setEditingAccount({ account: a, epoch: accountEpochRef.current })}>編集</Button>}
          {a?.can_edit && <Button size="sm" disabled={mapBusy || summaryInvalidated} className="text-fu-negative-text" onClick={() => { if (canCloseWith({ kind: 'archive' })) setArchivingAccount({ account: a, epoch: accountEpochRef.current }); }}>アーカイブ</Button>}
          <Button size="sm" onClick={() => setShowDocs(true)}><FileText className="size-3.5" />議事録</Button>
          <CloseButton onClick={() => { if (canClose()) onClose(); }} />
        </header>
        {closeError && (
          <div role="alert" className="flex flex-wrap items-center gap-2 bg-fu-negative-soft px-5 py-2.5 text-[13px] text-fu-negative-text">
            <span className="flex-1">{closeError}</span>
            {!mapBusy && pendingCloseIntent && (
              <>
                <Button size="sm" onClick={() => { setCloseError(''); setPendingCloseIntent(null); }}>キャンセル</Button>
                <Button
                  size="sm"
                  onClick={() => {
                    if (mapBusy) return;
                    const intent = pendingCloseIntent;
                    setPendingCloseIntent(null);
                    setCloseError('');
                    if (intent.kind === 'open_deal') {
                      onClose();
                      open(intent.dealId);
                    } else if (intent.kind === 'archive') {
                      if (a) setArchivingAccount({ account: a, epoch: accountEpochRef.current });
                    } else {
                      onClose();
                    }
                  }}
                >
                  {pendingCloseIntent.kind === 'open_deal'
                    ? '破棄して商談を開く'
                    : pendingCloseIntent.kind === 'archive'
                      ? '破棄してアーカイブ確認へ'
                      : '破棄して閉じる'}
                </Button>
              </>
            )}
          </div>
        )}
        {a && notice && <p role="status" className="bg-fu-positive-soft px-5 py-2 text-xs text-fu-positive-text">{notice}</p>}
        {error && (
          <div role="alert" className="flex items-center gap-2 bg-fu-negative-soft px-5 py-2.5 text-[13px] text-fu-negative-text">
            <span className="flex-1">{error}</span>
            <Button size="sm" onClick={() => { setError(''); setReloadKey((x) => x + 1); setMapRev((x) => x + 1); }}>読み直す</Button>
          </div>
        )}
        {a && (
          <>
            <DrawerTabs
              label="取引先の表示切替"
              value={tab}
              onChange={changeTab}
              tabs={[
                { id: 'detail', label: '詳細', domId: detailTabId },
                { id: 'map', label: '人脈マップ', domId: mapTabId },
              ]}
            />
            <div className="flex-1 overflow-y-auto px-5 py-4">
              <DrawerTabPanel labelledBy={detailTabId} active={tab === 'detail'}>
            <dl className="grid grid-cols-2 gap-3">
              <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2"><dt className="text-xs text-fu-muted">進行中の商談</dt><dd className="mt-0.5 text-sm font-medium tabular-nums">{summaryInvalidated ? '再読み込み待ち' : `${a.open_count}件・${money(a.open_amount)}`}</dd></div>
              <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-3"><dt className="text-xs text-fu-muted">基本情報</dt><dd className="mt-0.5 text-xs leading-5 text-fu-body">{a.website && <span className="flex items-center gap-1.5"><ExternalLink className="size-3" />{a.website}</span>}{a.phone && <span className="flex items-center gap-1.5"><Phone className="size-3" />{a.phone}</span>}{a.address && <span>{a.address}</span>}{!a.website && !a.phone && !a.address && <span className="text-fu-muted">未登録</span>}</dd></div>
              {(a.account_code || a.corporate_number || a.billing_address || a.payment_terms) && (
                <div className="col-span-2 grid grid-cols-1 gap-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-xs sm:grid-cols-2">
                  <div><dt className="text-fu-muted">顧客コード</dt><dd className="mt-0.5 font-mono text-fu-body">{a.account_code || '—'}</dd></div>
                  <div><dt className="text-fu-muted">法人番号（13桁）</dt><dd className="mt-0.5 font-mono tabular-nums text-fu-body">{a.corporate_number || '—'}</dd></div>
                  <div><dt className="text-fu-muted">請求先住所</dt><dd className="mt-0.5 text-fu-body">{a.billing_address || '—'}</dd></div>
                  <div><dt className="text-fu-muted">支払条件</dt><dd className="mt-0.5 text-fu-body">{a.payment_terms || '—'}</dd></div>
                </div>
              )}
            </dl>
            {a.description && <p className="mt-3 rounded-fu-md bg-fu-sunken px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap">{a.description}</p>}
            {defs.filter((d) => d.active && a.custom?.[d.key] !== undefined).length > 0 && <dl className="mt-3 grid grid-cols-2 gap-2 rounded-fu-md border border-fu-line px-3 py-2">{defs.filter((d) => d.active && a.custom?.[d.key] !== undefined).map((d) => { const v = a.custom?.[d.key]; return <div key={d.key}><dt className="text-xs text-fu-muted">{d.label}</dt><dd className="mt-0.5 text-[13px]">{typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : String(v)}</dd></div>; })}</dl>}

            {summaryInvalidated ? (
              <div className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs text-fu-muted">グループ集計を再読み込みしています…</div>
            ) : (
              <AccountHierarchyPanel accountId={a.id} refreshKey={reloadKey} />
            )}
            <AttachmentsPanel objectType="account" objectId={a.id} canWrite={a.can_edit} />
            <h3 className="mt-5 flex items-center gap-2 text-sm font-medium"><UsersRound className="size-4" />担当者 {!contactsInvalidated && <span className="text-xs font-normal text-fu-muted">{a.contacts.length}名（自分に見える範囲）</span>}</h3>
            {contactsInvalidated ? (
              <div className="mt-2"><Empty>担当者一覧を再読み込みできませんでした。「読み直す」を押してください。</Empty></div>
            ) : a.contacts.length === 0 ? <div className="mt-2"><Empty>この取引先に、あなたが閲覧できる担当者は登録されていません。</Empty></div> : (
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

            <h3 className="mt-5 flex items-center gap-2 text-sm font-medium"><CalendarDays className="size-4" />この取引先の商談 {!dealsInvalidated && <span className="text-xs font-normal text-fu-muted">{deals.length}件</span>}</h3>
            {dealsInvalidated ? (
              <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
                <span className="flex-1">{dealsError || '商談一覧を再読み込みできませんでした。「読み直す」を押してください。'}</span>
                <Button size="sm" onClick={() => setReloadKey((x) => x + 1)}>再試行</Button>
              </div>
            ) : deals.length === 0 ? <div className="mt-2"><Empty>あなたが見える商談はありません。</Empty></div> : (
              <ul className="mt-2 overflow-hidden rounded-fu-md border border-fu-line">
                {deals.map((d) => (
                  <li key={d.id} className="flex items-center gap-3 border-b border-fu-line px-3 py-2.5 last:border-0">
                    <div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium">{d.name}</p><p className="mt-0.5 text-xs text-fu-muted">{stageLabelOf(d.stage, d.id)}・{money(d.amount)}・期限 {day(d.close_date)}{d.is_stalled ? '・停滞' : ''}</p></div>
                    <Button
                      size="sm"
                      disabled={mapBusy}
                      onClick={() => {
                        if (canCloseWith({ kind: 'open_deal', dealId: d.id })) {
                          onClose();
                          open(d.id);
                        }
                      }}
                    >
                      開く
                    </Button>
                  </li>
                ))}
              </ul>
            )}
              </DrawerTabPanel>
              <DrawerTabPanel labelledBy={mapTabId} active={tab === 'map'}>
                {mapVisited && (
                  <RelationMapPanel
                    mode="account"
                    accountId={a.id}
                    refreshKey={mapRev}
                    invalidationRev={mapInvalidationRev}
                    knownContactIds={a.contacts.map((c) => c.id)}
                    knownContactFields={Object.fromEntries(a.contacts.map((c) => [c.id, { email: c.email, title: c.title, department: c.department, phone: c.phone, mobile: c.mobile }]))}
                    knownDealIds={deals.map((d) => d.id)}
                    stageLabelOf={stageLabelOf}
                    onSelectedDealChange={resolveSelectedDealStage}
                    onDataChanged={() => {
                      if (refreshKey !== undefined) {
                        ignoreNextMapRefreshRef.current = true;
                        onChanged?.();
                      } else {
                        setReloadKey((x) => x + 1);
                        onChanged?.();
                      }
                    }}
                    onVisibilityInvalidated={(reason) => {
                      setContactsInvalidated(true);
                      setDealsInvalidated(true);
                      setSummaryInvalidated(true);
                      cancelArchiveIntent();
                      if (reason === 'access_lost' && accountAccessLostRef.current) return;
                      setReloadKey((x) => x + 1);
                    }}
                    onDirtyChange={setMapDirty}
                    onBusyChange={setMapBusy}
                  />
                )}
              </DrawerTabPanel>
            </div>
          </>
        )}
      </div>
    </Modal>
    {showDocs && a && <DocumentsDialog parentType="account" parentId={accountId} me={me} canWrite={a.can_edit} onClose={() => setShowDocs(false)} onChanged={onChanged} />}
    {editingAccount && (
      <AccountForm
        account={editingAccount.account as any}
        onClose={() => setEditingAccount(null)}
        onSaved={(name) => {
          const snapEpoch = editingAccount.epoch;
          if (!mountedRef.current || accountAccessLostRef.current || snapEpoch !== accountEpochRef.current) return;
          setEditingAccount(null);
          setReloadKey((x) => x + 1);
          setMapRev((x) => x + 1);
          setNotice(`「${name}」を保存しました。`);
          onChanged?.();
        }}
      />
    )}
    {archivingAccount && (
      <AccountArchiveDialog
        account={archivingAccount.account}
        onClose={() => setArchivingAccount(null)}
        onArchived={() => {
          const snapEpoch = archivingAccount.epoch;
          if (!mountedRef.current || accountAccessLostRef.current || snapEpoch !== accountEpochRef.current) return;
          const archivedName = archivingAccount.account.name;
          setArchivingAccount(null);
          say?.(`「${archivedName}」をアーカイブしました。`);
          onClose();
          onChanged?.();
        }}
      />
    )}
    </>
  );
}
function AccountArchiveDialog({ account, onClose, onArchived }: { account: AccountDetail; onClose: () => void; onArchived: () => void }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const blocked = account.open_count > 0;
  const run = async () => {
    if (busy || blocked) return;
    setBusy(true); setError('');
    try {
      await api<{ id: string; archived: boolean }>('POST', '/accounts/' + account.id + '/archive', { version: account.version });
      if (mountedRef.current) onArchived();
    } catch (x) {
      if (mountedRef.current) { setError((x as Error).message); setBusy(false); }
    }
  };
  return (
    <Modal label="取引先をアーカイブ" onClose={() => { if (!busy) onClose(); }} canClose={() => !busy}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">取引先をアーカイブ</h2><CloseButton onClick={() => { if (!busy) onClose(); }} /></div>
      <div className="px-5 pb-5">
        <p className="text-sm leading-6 text-fu-body">「{account.name}」をアーカイブしますか？</p>
        <p className="mt-1.5 text-[13px] leading-5 text-fu-muted">アーカイブした取引先は一覧や検索結果に表示されなくなります。担当者・終了済みの商談・活動履歴は保持されます。</p>
        {blocked && <p role="alert" className="mt-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">進行中の商談が {account.open_count} 件あるためアーカイブできません。先に商談を完了（受注・失注）してください。</p>}
        {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
        <Button disabled={busy} onClick={() => { if (!busy) onClose(); }}>やめる</Button>
        <Button variant="primary" disabled={busy || blocked} onClick={() => void run()} className="bg-fu-negative text-fu-accent-ink hover:brightness-110">{busy ? 'アーカイブ中…' : 'アーカイブする'}</Button>
      </div>
    </Modal>
  );
}
