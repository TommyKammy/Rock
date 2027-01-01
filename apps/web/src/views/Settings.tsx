import { Archive, ArrowRightLeft, Bot, Boxes, Copy, Download, FileSpreadsheet, FileText, FileUp, Globe, KeyRound, Layers, LayoutGrid, Link2, LockKeyhole, Mail, Package, Pencil, RefreshCw, Share2, ShieldAlert, ShieldCheck, SlidersHorizontal, Tags, UserPlus, Users, Webhook, Workflow, Zap, type LucideIcon } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { ViewProps } from '@/App';
import { ApiError, api, currentUser, useData } from '@/lib/api';
import { CLIENT_MAX_BYTES, type CsvChunk, buildErrorCsv, remapChunkErrors, splitCsvIntoChunks } from '@/lib/csvChunk';
import { stageLabel, when } from '@/lib/format';
import { Badge, Button, CloseButton, Empty, Field, FormFooter, Loading, Modal, Stale, formOk, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import type { CustomDef } from '@/ui/CustomFields';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';
import { AccessPolicyPanel } from './AccessPolicyPanel';
import { AiGatewayPanel } from './AiGatewayPanel';
import { AiGovernancePanel } from './AiGovernancePanel';
import { CustomObjectsAdminPanel } from './CustomObjectsAdminPanel';
import { PageLayoutsPanel } from './PageLayoutsPanel';
import { AutomationPanel } from './AutomationPanel';
import { ExternalSyncPanel } from './ExternalSyncPanel';
import { EmailTemplatesPanel } from './EmailTemplatesPanel';
import { PipelineSettingsPanel } from './PipelineSettingsPanel';
import { PriceBooksPanel } from './PriceBooksPanel';
import { ProductsPanel } from './ProductsPanel';
import { ProposalControlPanel } from './ProposalControlPanel';
import { SharingRulesPanel } from './SharingRulesPanel';
import { WebToLeadPanel } from './WebToLeadPanel';

const OBJECT_LABEL: Record<string, string> = { deal: '商談', account: '取引先', contact: '担当者', lead: 'リード' };
const TYPE_LABEL: Record<string, string> = { text: 'テキスト', textarea: '長文', number: '数値', integer: '整数', date: '日付', boolean: 'はい/いいえ', select: '選択肢' };
const OUTCOME: Record<string, { label: string; tone: 'green' | 'red' | 'yellow' }> = {
  success: { label: '成功', tone: 'green' }, denied: { label: '拒否', tone: 'red' }, failure: { label: '失敗', tone: 'yellow' },
};
type AuditRow = {
  id: number; occurred_at: string; actor_id: string | null; actor_name: string | null; actor_label: string;
  action: string; object_type: string; object_id: string; outcome: string; detail: Record<string, unknown>;
  auth_method?: string | null; token_id?: string | null; token_name?: string | null;
  ai_worker_id?: string | null; ai_worker_name?: string | null; run_id?: string | null;
};
type AdminUser = { id: string; name: string; role: string; email: string | null; active: boolean; is_admin: boolean };
type ImportResult = { total: number; imported: number; skipped: number; errors: { row: number; message: string }[]; errorsTruncated?: number; acceptedKeys?: string[] };

/** Grouped settings navigation, modelled after Prood's settings stack: grouped rail, one category at a time. */
type SettingsGroup = { label: string; items: { id: string; label: string; icon: LucideIcon }[] };
const SETTINGS_GROUPS: SettingsGroup[] = [
  { label: '営業設定', items: [
    { id: 'sales-process', label: '営業プロセス', icon: Workflow },
    { id: 'pipelines', label: 'パイプライン設定', icon: Layers },
    { id: 'products', label: '製品マスタ', icon: Package },
    { id: 'price-books', label: '価格表', icon: Tags },
    { id: 'sharing-rules', label: '共有ルール', icon: Share2 },
    { id: 'automation', label: '自動化ルール', icon: Zap },
    { id: 'email-templates', label: 'メールテンプレート', icon: FileText },
    { id: 'custom-fields', label: 'カスタム項目', icon: SlidersHorizontal },
    { id: 'custom-objects', label: 'カスタムオブジェクト・数式', icon: Boxes },
    { id: 'page-layouts', label: 'ページレイアウト', icon: LayoutGrid },
    { id: 'retention', label: 'データ保持・匿名化', icon: Archive },
  ] },
  { label: 'AI・モデル', items: [
    { id: 'ai-gateway', label: 'AIゲートウェイ', icon: Bot },
    { id: 'ai-governance', label: 'AIガバナンス管理', icon: ShieldAlert },
    { id: 'proposal-control', label: '提案機能の停止・再開', icon: ShieldCheck },
  ] },
  { label: 'データ・連携', items: [
    { id: 'external-sync', label: 'メール・予定同期', icon: Mail },
    { id: 'web-to-lead', label: 'Web-to-Lead フォーム', icon: Globe },
    { id: 'data', label: 'データの入出力', icon: FileSpreadsheet },
    { id: 'duplicates', label: '重複候補の統合', icon: Copy },
    { id: 'webhooks', label: 'Webhook', icon: Webhook },
    { id: 'tokens', label: 'APIトークン', icon: KeyRound },
    { id: 'scim', label: 'SCIMロール同期', icon: Link2 },
  ] },
  { label: '組織・監査', items: [
    { id: 'my-tokens', label: '自分名義のAPIトークン', icon: KeyRound },
    { id: 'users', label: '利用者とロール', icon: Users },
    { id: 'access-policy', label: '権限ポリシー管理', icon: ShieldCheck },
    { id: 'handover', label: '担当の一括移管', icon: ArrowRightLeft },
    { id: 'audit', label: '監査ログ', icon: ShieldCheck },
  ] },
];
const ADMIN_ONLY_NOTICE = 'カスタム項目の定義、監査ログ、利用者一覧は部長（管理者）だけが開けます。データのCSV出力・リード取込は部長と課長が使えます。';

export function Settings({ me, rev, changed, say }: ViewProps) {
  const canExport = Boolean(me.capabilities.Deal?.export);
  const canImport = Boolean(me.capabilities.Lead?.import) || Boolean(me.isManager);
  const allowed = new Set<string>(['my-tokens', 'external-sync', 'email-templates']);
  if (me.isManager || me.isAdmin) { allowed.add('sales-process'); allowed.add('pipelines'); allowed.add('products'); allowed.add('price-books'); allowed.add('sharing-rules'); allowed.add('automation'); }
  if (me.isAdmin) { allowed.add('ai-gateway'); allowed.add('ai-governance'); allowed.add('proposal-control'); allowed.add('custom-fields'); allowed.add('custom-objects'); allowed.add('page-layouts'); allowed.add('retention'); allowed.add('web-to-lead'); allowed.add('webhooks'); allowed.add('tokens'); allowed.add('scim'); allowed.add('users'); allowed.add('access-policy'); allowed.add('handover'); allowed.add('audit'); }
  if (canExport || canImport) allowed.add('data');
  if (canImport) allowed.add('duplicates');
  const groups = SETTINGS_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => allowed.has(i.id)) })).filter((g) => g.items.length > 0);
  const allItems = groups.flatMap((g) => g.items);
  const fallbackId = allItems[0]?.id ?? '';
  const [category, setCategory] = useState(() => {
    try { const saved = sessionStorage.getItem('rock-settings-category'); return saved && allItems.some((i) => i.id === saved) ? saved : fallbackId; } catch { return fallbackId; }
  });
  const activeId = allItems.some((i) => i.id === category) ? category : fallbackId;
  const [visited, setVisited] = useState<Set<string>>(() => new Set(activeId ? [activeId] : []));
  useEffect(() => { if (!activeId) return; setVisited((prev) => (prev.has(activeId) ? prev : new Set(prev).add(activeId))); }, [activeId]);
  const select = (id: string) => {
    setCategory(id); setVisited((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    try { sessionStorage.setItem('rock-settings-category', id); } catch { /* private mode */ }
  };
  if (!allItems.length) {
    return (
      <div className="rounded-fu-lg border border-fu-line bg-fu-surface p-6 shadow-fu-card sm:p-8">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-fu-md border border-fu-line bg-fu-sunken text-fu-body"><ShieldCheck className="size-4" /></span>
          <div><h2 className="text-base font-medium">管理者向けの設定は表示されていません</h2><p className="mt-1.5 max-w-2xl text-[13px] leading-6 text-fu-muted">{ADMIN_ONLY_NOTICE}</p></div>
        </div>
      </div>
    );
  }
  const panelFor = (id: string) => {
    switch (id) {
      case 'sales-process': return <SalesProcessPanel changed={changed} say={say} />;
      case 'pipelines': return <PipelineSettingsPanel changed={changed} say={say} />;
      case 'products': return <ProductsPanel isAdmin={me.isAdmin} changed={changed} say={say} />;
      case 'price-books': return <PriceBooksPanel isAdmin={me.isAdmin} changed={changed} say={say} />;
      case 'sharing-rules': return <SharingRulesPanel say={say} />;
      case 'automation': return <AutomationPanel isAdmin={me.isAdmin} say={say} />;
      case 'email-templates': return <EmailTemplatesPanel me={me} say={say} />;
      case 'custom-fields': return <CustomFieldsPanel rev={rev} changed={changed} say={say} />;
      case 'custom-objects': return <CustomObjectsAdminPanel say={say} />;
      case 'page-layouts': return <PageLayoutsPanel say={say} />;
      case 'ai-gateway': return <AiGatewayPanel />;
      case 'ai-governance': return <AiGovernancePanel say={say} />;
      case 'proposal-control': return <ProposalControlPanel />;
      case 'retention': return <RetentionPanel say={say} />;
      case 'external-sync': return <ExternalSyncPanel say={say} />;
      case 'web-to-lead': return <WebToLeadPanel say={say} />;
      case 'data': return <DataPanel isAdmin={me.isAdmin} canExport={canExport} canImport={canImport} changed={changed} say={say} />;
      case 'duplicates': return <DuplicatePanel changed={changed} say={say} />;
      case 'webhooks': return <WebhooksPanel say={say} />;
      case 'tokens': return <TokensPanel say={say} />;
      case 'my-tokens': return <MyTokensPanel say={say} />;
      case 'scim': return <ScimSettingsPanel changed={changed} say={say} />;
      case 'users': return <UsersPanel rev={rev} changed={changed} say={say} />;
      case 'access-policy': return <AccessPolicyPanel changed={changed} say={say} />;
      case 'handover': return <HandoverPage rev={rev} changed={changed} say={say} />;
      case 'audit': return <AuditPanel rev={rev} say={say} />;
      default: return null;
    }
  };
  return (
    <div className="grid gap-4 lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-7">
      <aside className="hidden lg:block">
        <div className="sticky top-6 space-y-5">
          <nav aria-label="設定メニュー" className="space-y-5">
            {groups.map((group, index) => (
              <div key={group.label} className={cn(index > 0 && 'border-t border-fu-line pt-4')}>
                <p className="px-3 pb-1.5 text-[11px] font-medium tracking-[0.06em] text-fu-muted">{group.label}</p>
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const Icon = item.icon; const on = item.id === activeId;
                    return (
                      <li key={item.id}>
                        <button type="button" aria-current={on ? 'page' : undefined} onClick={() => select(item.id)}
                          className={cn('flex w-full items-center gap-2.5 rounded-fu-md px-3 py-2 text-left text-[13px] leading-5 focus-visible:-outline-offset-2',
                            on ? 'bg-fu-accent-soft font-semibold text-fu-accent-text' : 'text-fu-body hover:bg-fu-hover hover:text-fu-ink')}>
                          <Icon className="size-4 shrink-0" aria-hidden="true" /><span>{item.label}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
          {!me.isAdmin && (
            <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-xs leading-5 text-fu-muted">
              <p className="flex items-center gap-1.5 font-medium text-fu-body"><LockKeyhole className="size-3.5" />管理者向けの設定</p>
              <p className="mt-1">カスタム項目・監査ログ・利用者管理などは部長（管理者）だけに表示されます。</p>
            </div>
          )}
        </div>
      </aside>
      <div className="min-w-0">
        <label className="mb-3 block lg:hidden">
          <span className="mb-1 block text-xs font-medium text-fu-muted">表示する設定</span>
          <select aria-label="設定カテゴリ" value={activeId} onChange={(e) => select(e.target.value)} className={cn(selectClass, 'h-10 w-full rounded-fu-md')}>
            {groups.map((g) => <optgroup key={g.label} label={g.label}>{g.items.map((i) => <option key={i.id} value={i.id}>{i.label}</option>)}</optgroup>)}
          </select>
        </label>
        <div className="overflow-hidden rounded-fu-lg border border-fu-line bg-fu-surface shadow-fu-card">
          {allItems.map((item) => (
            <div key={item.id} hidden={item.id !== activeId}>{visited.has(item.id) ? panelFor(item.id) : null}</div>
          ))}
        </div>
        {!me.isAdmin && (
          <p className="mt-3 flex items-start gap-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-xs leading-5 text-fu-muted lg:hidden"><LockKeyhole className="mt-0.5 size-3.5 shrink-0" />{ADMIN_ONLY_NOTICE}</p>
        )}
      </div>
    </div>
  );
}


function DataPanel({ isAdmin, canExport, canImport, changed, say }: { isAdmin: boolean; canExport: boolean; canImport: boolean; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState(0);
  const [chunks, setChunks] = useState<CsvChunk[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [progress, setProgress] = useState<{ doneChunks: number; totalChunks: number; doneRows: number; totalRows: number } | null>(null);
  const [cancelledNote, setCancelledNote] = useState('');
  const [target, setTarget] = useState<'leads' | 'accounts' | 'contacts' | 'deals' | 'products'>('leads');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [previewComplete, setPreviewComplete] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelRef = useRef(false);
  const TARGETS = [
    ['leads', 'リード'], ['accounts', '取引先'], ['contacts', '担当者'], ['deals', '商談'],
    ...(isAdmin ? [['products', '製品マスタ'] as const] : []),
  ] as const;
  const HINTS: Record<string, string> = {
    leads: 'ヘッダー: companyName, contactName, title, email, phone, source, status, estimatedAmount, notes（companyNameのみ必須）。メールまたは会社名＋担当者名が既存リードと重複する行は取り込みません。',
    accounts: 'ヘッダー: 取引先名/name（必須）, 業種/industry, 顧客コード/accountCode, 法人番号/corporateNumber（13桁）, 顧客区分/customerType（prospect/customer/partner/vendor/other）, 取引ステータス/accountStatus（active/inactive/suspended）, 請求先住所/billingAddress, 支払条件/paymentTerms, Webサイト/website, 電話番号/phone, 所在地/address, 説明/description, 担当者メール/ownerEmail。同名・同コード・同法人番号の既存取引先はスキップします。',
    contacts: 'ヘッダー: 取引先名/accountName または 取引先ID/accountId, 氏名/name（必須）, 役職/title, 部署/department, メールアドレス/email, 電話番号/phone, 携帯電話/mobile, 主担当/isPrimary, 担当者メール/ownerEmail。取引先は先に取り込んでください。同一取引先でメール（なければ氏名）が重複する行はスキップします。',
    deals: 'ヘッダー: 商談名/name（必須）, 取引先名/accountName または accountId, ステージ/stage（英語IDまたは日本語名）, 金額/amount（円・整数）, 完了予定日/closeDate（YYYY-MM-DD）, 次の一手/nextStep, 次の一手の期限/nextStepDueDate, 失注理由/lostReason, 担当者メール/ownerEmail。同一取引先の同名商談はスキップ。失注は失注理由が必須です。',
    products: 'ヘッダー: 商品コード/code（必須）, 商品名/name（必須）, カテゴリ/category, 単位/unit, 定価/unitPrice（円・整数）, 最低単価/minUnitPrice（円・整数・空欄可）, 既定税率/defaultTaxRate（0/8/10）, 説明/description, 有効/active。管理者のみ取込可。既存の商品コードと重複する行はスキップします。',
  };
  const download = async (resource: string, label: string) => {
    setBusy('export:' + resource); setError('');
    try {
      const r = await fetch('/api/exports/' + resource + '/enhanced', { headers: { 'x-rock-user': currentUser() ?? '' }, credentials: 'include' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j as { error?: string }).error ?? 'CSVを出力できませんでした。'); }
      const blob = await r.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = resource + '.csv'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      say(label + 'のCSV（日本語見出し・BOM付き・カスタム項目含む）を出力しました。');
    } catch (e) { setError((e as Error).message); say((e as Error).message, true); } finally { setBusy(''); }
  };
  const downloadXlsx = async (resource: string, label: string) => {
    setBusy('xlsx:' + resource); setError('');
    try {
      const r = await fetch('/api/export/xlsx?entity=' + encodeURIComponent(resource), { headers: { 'x-rock-user': currentUser() ?? '' }, credentials: 'include' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j as { error?: string }).error ?? 'Excelを出力できませんでした。'); }
      const blob = await r.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = resource + '.xlsx'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      say(label + 'のExcel（.xlsx・日本語見出し・カスタム項目含む）を出力しました。');
    } catch (e) { setError((e as Error).message); say((e as Error).message, true); } finally { setBusy(''); }
  };
  const downloadErrors = (errors: { row: number; message: string }[]) => {
    const csvText = buildErrorCsv(errors);
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${target}-import-errors.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };
  const pick = async (file: File | undefined) => {
    setPreview(null); setPreviewComplete(false); setResult(null); setError(''); setCancelledNote(''); setProgress(null);
    if (!file) { setFileName(''); setFileSize(0); setChunks([]); setTotalRows(0); return; }
    setFileName(file.name); setFileSize(file.size);
    if (file.size > CLIENT_MAX_BYTES) {
      setError('CSVは20MB以内にしてください。');
      setChunks([]); setTotalRows(0);
      return;
    }
    try {
      const text = await file.text();
      const split = splitCsvIntoChunks(text);
      setChunks(split.chunks);
      setTotalRows(split.totalRows);
    } catch (e) {
      setError((e as Error).message);
      setChunks([]); setTotalRows(0);
    }
  };
  const cancelImport = () => {
    cancelRef.current = true;
    abortRef.current?.abort();
  };
  const runImport = async (dryRun: boolean) => {
    if (chunks.length === 0) { setError('取り込むCSVファイルを選んでください。'); return; }
    cancelRef.current = false;
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(dryRun ? 'dry' : 'import'); setError(''); setCancelledNote('');
    if (dryRun) setPreviewComplete(false);
    setProgress({ doneChunks: 0, totalChunks: chunks.length, doneRows: 0, totalRows });
    const agg: ImportResult = { total: 0, imported: 0, skipped: 0, errors: [], errorsTruncated: 0 };
    const seenKeys: string[] = [];
    const trackDuplicates = dryRun && chunks.length > 1;
    let doneRows = 0;
    let doneChunks = 0;
    try {
      for (const chunk of chunks) {
        if (cancelRef.current) break;
        const payload = trackDuplicates
          ? { csv: chunk.csv, dryRun: true, trackDuplicates: true, priorKeys: seenKeys }
          : { csv: chunk.csv, dryRun };
        const r = await api<ImportResult>('POST', '/imports/' + target, payload, ac.signal);
        agg.total += r.total;
        agg.imported += r.imported;
        agg.skipped += r.skipped;
        agg.errors.push(...remapChunkErrors(r.errors, chunk.startRow));
        agg.errorsTruncated = (agg.errorsTruncated ?? 0) + (r.errorsTruncated ?? 0);
        if (trackDuplicates && r.acceptedKeys?.length) {
          seenKeys.push(...r.acceptedKeys);
        }
        doneChunks += 1;
        doneRows += chunk.rowCount;
        setProgress({ doneChunks, totalChunks: chunks.length, doneRows, totalRows });
      }
      const finalResult: ImportResult = {
        total: agg.total,
        imported: agg.imported,
        skipped: agg.skipped,
        errors: agg.errors,
        ...(agg.errorsTruncated ? { errorsTruncated: agg.errorsTruncated } : {}),
      };
      if (cancelRef.current) {
        if (dryRun) {
          setPreview(finalResult);
          setPreviewComplete(false);
          setCancelledNote(`確認を中断しました（${doneChunks}/${chunks.length}チャンク完了）。全チャンクの確認が完了していないため、そのまま取り込むことはできません。`);
        } else {
          setResult(finalResult); setPreview(null); setPreviewComplete(false);
          if (finalResult.imported > 0) changed();
          setCancelledNote(`取込を中断しました（${doneChunks}/${chunks.length}チャンク確定済み・${finalResult.imported}件）。同じファイルで再実行すると既存行は自動スキップされ安全に再開できます。`);
        }
      } else if (dryRun) {
        setPreview(finalResult);
        setPreviewComplete(doneChunks === chunks.length);
      } else {
        setResult(finalResult); setPreview(null); setPreviewComplete(false); changed();
        const label = TARGETS.find((t) => t[0] === target)?.[1] ?? target;
        say(`${finalResult.imported.toLocaleString('ja-JP')}件の${label}を取り込みました。`);
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError' || cancelRef.current) {
        const finalResult: ImportResult = {
          total: agg.total,
          imported: agg.imported,
          skipped: agg.skipped,
          errors: agg.errors,
          ...(agg.errorsTruncated ? { errorsTruncated: agg.errorsTruncated } : {}),
        };
        if (dryRun) {
          setPreview(finalResult);
          setPreviewComplete(false);
          setCancelledNote(`確認を中断しました（${doneChunks}/${chunks.length}チャンク完了）。全チャンクの確認が完了していないため、そのまま取り込むことはできません。`);
        } else {
          setResult(finalResult); setPreview(null); setPreviewComplete(false);
          if (finalResult.imported > 0) changed();
          setCancelledNote(`取込を中断しました（${doneChunks}/${chunks.length}チャンク確定済み・${finalResult.imported}件）。同じファイルで再実行すると既存行は自動スキップされ安全に再開できます。`);
        }
      } else {
        if (dryRun) setPreviewComplete(false);
        if (!dryRun && agg.imported > 0) {
          setResult({ total: agg.total, imported: agg.imported, skipped: agg.skipped, errors: agg.errors, ...(agg.errorsTruncated ? { errorsTruncated: agg.errorsTruncated } : {}) });
          changed();
          setCancelledNote(`通信・サーバーエラー前に ${agg.imported.toLocaleString('ja-JP')} 件が確定済みです。同じファイルで再実行すると既存行は自動スキップされます。`);
        }
        setError((e as Error).message);
      }
    } finally {
      abortRef.current = null;
      setBusy('');
    }
  };
  const show = result ?? preview;
  const isImporting = busy === 'dry' || busy === 'import';
  const progressPct = progress && progress.totalRows > 0 ? Math.min(100, Math.round((progress.doneRows / progress.totalRows) * 100)) : 0;
  return (
    <section className="min-w-0">
      <SettingsHeader icon={FileSpreadsheet} title="データの入出力" description="CSVのエクスポートと取込。出力には、あなたが今見られる範囲のデータだけが入ります。出力・取込は監査ログに記録されます。" />
      <SettingsBody>
        {error && <p role="alert" className="mb-4 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-[13px] text-fu-negative-text">{error}</p>}
        {cancelledNote && <p role="status" className="mb-4 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-[13px] text-fu-warning-text">{cancelledNote}</p>}
        {canExport && (
          <section aria-label="エクスポート" className="grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)] md:gap-8">
            <div>
              <h3 className="text-sm font-medium">エクスポート</h3>
              <p className="mt-1 text-xs leading-5 text-fu-muted">Excel向け・日本語見出し・BOM付き。カスタム項目も含まれます。</p>
            </div>
            <div className="space-y-2">
              <div className="flex flex-wrap content-start gap-2">
                {([['deals', '商談'], ['accounts', '取引先'], ['contacts', '担当者'], ['leads', 'リード']] as const).map(([res, label]) => (
                  <Button key={res} size="sm" disabled={Boolean(busy)} onClick={() => void download(res, label)}><Download className="size-3.5" />{label} CSV</Button>
                ))}
              </div>
              <div className="flex flex-wrap content-start gap-2">
                {([['deals', '商談'], ['accounts', '取引先'], ['contacts', '担当者'], ['leads', 'リード'], ['quotes', '見積']] as const).map(([res, label]) => (
                  <Button key={res} size="sm" disabled={Boolean(busy)} onClick={() => void downloadXlsx(res, label)}><FileSpreadsheet className="size-3.5" />{label} Excel (.xlsx)</Button>
                ))}
              </div>
            </div>
          </section>
        )}
        {canExport && canImport && <hr className="my-6 border-fu-line" />}
        {canImport && (
          <section aria-label="CSV取込" className="grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)] md:gap-8">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-medium"><FileUp className="size-4" />CSV取込</h3>
              <p className="mt-1 text-xs leading-5 text-fu-muted">リード・取引先・担当者・商談・製品マスタをCSVから取り込みます。最大20,000行・20MBまで対応（UI側で2,000行ずつ自動分割送信、1リクエスト上限は2,500行・2MB）。プレビュー（確認）では保存しません。</p>
              <p className="mt-2 text-xs leading-5 text-fu-muted">{HINTS[target]}</p>
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap gap-2" role="tablist" aria-label="取り込むデータ">
                {TARGETS.map(([id, label]) => <Button key={id} size="sm" disabled={isImporting} variant={target === id ? 'primary' : 'outline'} onClick={() => { setTarget(id); setPreview(null); setPreviewComplete(false); setResult(null); setError(''); setCancelledNote(''); setProgress(null); }}>{label}</Button>)}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <label className={cn('inline-flex cursor-pointer items-center gap-2 rounded-full border border-fu-line-strong bg-fu-surface px-3 py-1.5 text-xs font-medium hover:bg-fu-hover', isImporting && 'pointer-events-none opacity-50')}>
                  <FileUp className="size-3.5" />CSVファイルを選ぶ<input type="file" accept=".csv,text/csv,text/plain" disabled={isImporting} className="sr-only" onChange={(e) => void pick(e.target.files?.[0])} />
                </label>
                {fileName && <span className="text-xs text-fu-muted">{fileName}（{fileSize.toLocaleString('ja-JP')} バイト{chunks.length > 0 ? `・${totalRows.toLocaleString('ja-JP')}行・${chunks.length}チャンクに自動分割` : ''}）</span>}
                <Button size="sm" disabled={Boolean(busy) || chunks.length === 0} onClick={() => void runImport(true)}>{busy === 'dry' ? '確認中…' : '取込内容を確認'}</Button>
                {preview && previewComplete && !isImporting && <Button size="sm" variant="primary" disabled={Boolean(busy) || preview.imported === 0} onClick={() => void runImport(false)}>この内容で取り込む（{preview.imported.toLocaleString('ja-JP')}件）</Button>}
                {isImporting && <Button size="sm" variant="outline" onClick={cancelImport}>中断</Button>}
              </div>
              {isImporting && progress && (
                <div role="status" className="mt-3 space-y-1.5 text-xs text-fu-muted">
                  <p>処理中: チャンク {progress.doneChunks}/{progress.totalChunks}（{progress.doneRows.toLocaleString('ja-JP')} / {progress.totalRows.toLocaleString('ja-JP')} 行）</p>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-fu-sunken">
                    <div className="h-full bg-fu-accent transition-all" style={{ width: `${progressPct}%` }} />
                  </div>
                </div>
              )}
              {show && (
                <div role="status" className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken p-3 text-[13px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p>{result ? '取り込み結果' : '確認結果（まだ取り込んでいません）'}：全{show.total.toLocaleString('ja-JP')}行・取り込{result ? show.imported.toLocaleString('ja-JP') : '可能 ' + show.imported.toLocaleString('ja-JP')}件・スキップ{show.skipped.toLocaleString('ja-JP')}件</p>
                    {show.errors.length > 0 && (
                      <Button size="sm" variant="outline" onClick={() => downloadErrors(show.errors)}>
                        <Download className="size-3.5" />エラー一覧をCSVダウンロード
                      </Button>
                    )}
                  </div>
                  {show.errors.length > 0 && (
                    <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-fu-negative-text">
                      {show.errors.slice(0, 100).map((e, idx) => <li key={`${e.row}:${idx}`}>{e.row}行目：{e.message}</li>)}
                    </ul>
                  )}
                  {(show.errors.length > 100 || (show.errorsTruncated ?? 0) > 0) && (
                    <p className="mt-1 text-xs text-fu-muted">
                      先頭100件を表示しています{show.errorsTruncated ? `（サーバー側で省略されたエラー: ${show.errorsTruncated.toLocaleString('ja-JP')}件）` : ''}。全取得分はCSVダウンロードで確認できます。
                    </p>
                  )}
                  {result && show.errors.length > 0 && <p className="mt-1 text-xs text-fu-muted">不正な行は取り込まず、残りの有効な行だけを取り込みました。</p>}
                </div>
              )}
            </div>
          </section>
        )}
      </SettingsBody>
    </section>
  );
}

type DuplicateRecord = { id: string; name?: string; company_name?: string; contact_name?: string; email?: string; phone?: string; website?: string; account_name?: string; owner_name?: string };
type DuplicateGroup = { entity: 'account' | 'contact' | 'lead'; match: string; key: string; records: DuplicateRecord[] };

function DuplicatePanel({ changed, say }: { changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<{ groups: DuplicateGroup[] }>('/duplicates');
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState('');
  const ENTITY: Record<string, string> = { account: '取引先', contact: '担当者', lead: 'リード' };
  const MATCH: Record<string, string> = { name: '名称一致', domain: 'Webドメイン一致', corporate_number: '法人番号一致', account_code: '顧客コード一致', email: 'メール一致', phone: '電話番号一致', company_contact: '会社名＋担当者名一致' };
  const toggle = (gid: string, id: string) => setPicked((p) => { const cur = p[gid] ?? []; return { ...p, [gid]: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] }; });
  const merge = async (group: DuplicateGroup, gid: string) => {
    const ids = picked[gid] ?? [];
    if (ids.length < 2) { say('統合するレコードを2件以上選んでください。', true); return; }
    // 担当者の統合では役割・メモと添付も統合先へ移り、統合元を見られなかった人にも見えるようになり得る。
    const visibilityNote = group.entity === 'contact' ? '\n\n統合元の商談関係者の役割・メモと添付ファイルは、統合先の担当者を閲覧できる利用者にも見えるようになる場合があります。役割・メモの閲覧には、その商談の閲覧権限も必要です。\n\n' : '';
    if (!window.confirm(ENTITY[group.entity] + 'を統合します。最初に選んだレコードを残し、残りはアーカイブします。関連する商談・担当者・タスク等のリンクも付け替えます。' + visibilityNote + 'よろしいですか？')) return;
    setBusy(gid);
    try {
      await api('POST', '/duplicates/merge', { entity: group.entity, primaryId: ids[0], duplicateIds: ids.slice(1) });
      setPicked((p) => { const n = { ...p }; delete n[gid]; return n; });
      await reload(); changed(); say(ENTITY[group.entity] + 'を統合しました。');
    } catch (e) { say((e as Error).message, true); } finally { setBusy(''); }
  };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Copy} title="重複候補の検出と統合" description="取引先（名称・Webドメイン）、担当者（メール・電話）、リード（メール・会社名＋担当者・電話）の重複候補です。統合は元に戻せませんが、重複側はアーカイブされ監査ログに残ります。" actions={<Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />再検出</Button>} />
      <SettingsBody>
        <Stale error={error} />
        {!data ? <Loading error={error} /> : data.groups.length === 0 ? <Empty>重複候補は見つかりませんでした。</Empty> : (
          <div className="space-y-3">
            {data.groups.map((group) => {
              const gid = group.entity + ':' + group.match + ':' + group.key; const selected = picked[gid] ?? [];
              return (
                <div key={gid} className="overflow-hidden rounded-fu-md border border-fu-line">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fu-line bg-fu-sunken px-3 py-2.5">
                    <p className="text-sm font-medium"><Badge tone="yellow">{ENTITY[group.entity]}・{MATCH[group.match] ?? group.match}</Badge><span className="ml-2 text-xs font-normal text-fu-muted">{group.key}</span></p>
                    <Button size="sm" variant="primary" disabled={selected.length < 2 || busy === gid} onClick={() => void merge(group, gid)}>{busy === gid ? '統合中…' : '選択した' + selected.length + '件を統合（最初の1件を残す）'}</Button>
                  </div>
                  <ul className="divide-y divide-fu-line px-3">
                    {group.records.map((r) => (
                      <li key={r.id} className="py-2.5"><label className="flex flex-wrap items-center gap-2 text-[13px]"><input type="checkbox" checked={selected.includes(r.id)} onChange={() => toggle(gid, r.id)} /><span className="font-medium">{group.entity === 'lead' ? (r.company_name ?? '') + ' / ' + (r.contact_name ?? '') : r.name}</span><span className="text-xs text-fu-muted">{[r.email, r.phone, r.website, r.account_name, r.owner_name].filter(Boolean).join('・')} {selected.includes(r.id) ? (selected[0] === r.id ? '【統合先】' : '【アーカイブ】') : ''}</span></label></li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </SettingsBody>
    </section>
  );
}

type ProcessData = {
  probabilities: { contact: number; discovery: number; proposal: number; negotiation: number };
  stallDays: number; updatedAt: string | null; updatedBy: string | null;
  actual: { sample_size: number; won_count: number; lost_count: number; win_rate_pct: number | null; avg_won_amount?: number | null; byStage: { stage: string; decided_count: number; won_count: number; rate_pct: number | null }[]; note: string };
};

function SalesProcessPanel({ changed, say }: { changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<ProcessData>('/sales-process');
  const [prob, setProb] = useState({ contact: '10', discovery: '25', proposal: '50', negotiation: '75' });
  const [stall, setStall] = useState('14');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data) return;
    setProb({ contact: String(data.probabilities.contact), discovery: String(data.probabilities.discovery), proposal: String(data.probabilities.proposal), negotiation: String(data.probabilities.negotiation) });
    setStall(String(data.stallDays));
  }, [data?.updatedAt, data?.probabilities.contact, data?.probabilities.discovery, data?.probabilities.proposal, data?.probabilities.negotiation, data?.stallDays]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const probabilities = { contact: Number(prob.contact), discovery: Number(prob.discovery), proposal: Number(prob.proposal), negotiation: Number(prob.negotiation) };
      await api('PUT', '/sales-process', { probabilities, stallDays: Number(stall) });
      await reload(); changed(); say('営業プロセス設定（ステージ確率・停滞日数）を更新しました。');
    } catch (x) { say((x as Error).message, true); } finally { setBusy(false); }
  };
  if (!data) return (<section className="min-w-0"><SettingsHeader icon={Workflow} title="営業プロセス設定" description="予測の加重額・目標の着地見込み・予測ブリッジには、ここで設定したステージ確率を使います。" /><SettingsBody><Loading error={error} /></SettingsBody></section>);
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Workflow} title="営業プロセス設定" description="予測の加重額・目標の着地見込み・予測ブリッジには、ここで設定したステージ確率を使います。過去の予測スナップショットは撮影時の確率を保持します。停滞日数は「最終顧客接点からの経過日数」がこの日数を超えた進行中商談を要注意として扱う基準です。" />
      <SettingsBody>
        <Stale error={error} />
        <form onSubmit={(e) => void save(e)}>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {([['contact', '初回接触'], ['discovery', 'ヒアリング'], ['proposal', '提案'], ['negotiation', '交渉']] as const).map(([key, label]) => (
              <label key={key} className="text-xs leading-5 text-fu-muted">{label}の確率（%）<input aria-label={label + 'の確率'} type="number" min={0} max={100} step={1} value={prob[key]} onChange={(e) => setProb((p) => ({ ...p, [key]: e.target.value }))} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
            ))}
            <label className="text-xs leading-5 text-fu-muted">停滞日数（日）<input aria-label="停滞日数" type="number" min={1} max={365} step={1} value={stall} onChange={(e) => setStall(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs leading-5 text-fu-muted">受注は100%・失注は0%として固定です。{data.updatedAt ? when(data.updatedAt) + 'に' + (data.updatedBy ?? '管理者') + 'が更新' : '未設定（既定値）'}</p>
            <Button type="submit" variant="primary" size="sm" disabled={busy}>{busy ? '保存中…' : '設定を保存'}</Button>
          </div>
        </form>
        <div className="mt-6 border-t border-fu-line pt-5">
          <h3 className="text-sm font-medium">実績確率（参考値）</h3>
          <p className="mt-1 text-xs leading-5 text-fu-muted">見える範囲の受注・失注済み {data.actual.sample_size}件（受注 {data.actual.won_count}件・失注 {data.actual.lost_count}件）、実績受注率 {data.actual.win_rate_pct === null ? '—' : data.actual.win_rate_pct + '%'}。{data.actual.note}</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-4">
            {data.actual.byStage.map((x) => (
              <div key={x.stage} className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5"><p className="text-xs text-fu-muted">{stageLabel(x.stage)}</p><p className="mt-1 text-base font-medium tabular-nums">{x.rate_pct === null ? '—' : x.rate_pct + '%'}<span className="ml-1 text-xs font-normal text-fu-muted">（{x.won_count}/{x.decided_count}件）</span></p></div>
            ))}
          </div>
        </div>
      </SettingsBody>
    </section>
  );
}

type WebhookEndpoint = { id: string; name: string; url: string; events: string[]; active: boolean; created_at: string; updated_at: string; created_by_name: string | null; last_delivery: { event_type: string; status: string; attempts: number; response_status: number | null; last_error: string | null } | null };

function WebhooksPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<{ endpoints: WebhookEndpoint[]; availableEvents: string[] }>('/webhooks');
  const [name, setName] = useState(''); const [url, setUrl] = useState(''); const [events, setEvents] = useState('*');
  const [secret, setSecret] = useState(''); const [busy, setBusy] = useState(false);
  const create = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setSecret('');
    try {
      const list = events.split(',').map((x) => x.trim()).filter(Boolean);
      const r = await api<WebhookEndpoint & { secret: string }>('POST', '/webhooks', { name, url, events: list.length ? list : ['*'] });
      setSecret(r.secret); setName(''); setUrl(''); setEvents('*'); await reload(); say('Webhookを作成しました。署名シークレットはこの画面に一度だけ表示します。');
    } catch (x) { say((x as Error).message, true); } finally { setBusy(false); }
  };
  const toggle = async (ep: WebhookEndpoint) => { try { await api('PATCH', '/webhooks/' + ep.id, { active: !ep.active }); await reload(); say(ep.name + 'を' + (ep.active ? '停止' : '再開') + 'しました。'); } catch (x) { say((x as Error).message, true); } };
  const rotate = async (ep: WebhookEndpoint) => { if (!window.confirm(ep.name + 'の署名シークレットを再発行しますか？ 送信先の検証設定も新しいシークレットに更新してください。')) return; try { const r = await api<{ secret: string }>('POST', '/webhooks/' + ep.id + '/rotate-secret', {}); setSecret(r.secret); say('署名シークレットを再発行しました。新しいシークレットは一度だけ表示します。'); } catch (x) { say((x as Error).message, true); } };
  const testPing = async (ep: WebhookEndpoint) => { try { await api('POST', '/webhooks/' + ep.id + '/test', {}); say(ep.name + 'へテスト送信を予約しました。配信結果は下の最新配信に表示されます。'); await reload(); } catch (x) { say((x as Error).message, true); } };
  const remove = async (ep: WebhookEndpoint) => { if (!window.confirm(ep.name + 'を削除しますか？ 配信履歴も削除されます。')) return; try { await api('DELETE', '/webhooks/' + ep.id); await reload(); say('Webhookを削除しました。'); } catch (x) { say((x as Error).message, true); } };
  const EVENT_JP: Record<string, string> = { '*': 'すべて', 'deal.created': '商談作成', 'deal.updated': '商談更新', 'deal.stage_changed': '商談ステージ変更', 'opportunity.closed_won': '受注', 'activity.logged': '活動記録', 'task.created': 'タスク作成', 'task.completed': 'タスク完了', 'webhook.ping': '接続テスト' };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Webhook} title="Webhook" description={<>外部システム連携。商談・タスク等のイベントを、登録したhttps URLへPOSTします。各配信はHMAC-SHA256（<code>X-Rock-Signature: sha256=…</code>、本文に対して計算）で署名し、失敗時は最大8回まで指数バックオフで再試行します。テスト送信・配信履歴も確認できます。</>} />
      <SettingsBody>
        <Stale error={error} />
        {secret && <div role="status" className="mb-4 rounded-fu-md border border-fu-line-strong bg-fu-sunken p-3 text-xs"><p className="font-medium">署名シークレット（この画面を離れると再表示できません）</p><p className="mt-1 break-all font-mono">{secret}</p></div>}
        <section aria-label="Webhookを追加" className="grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)] md:gap-8">
          <div><h3 className="text-sm font-medium">Webhookを追加</h3><p className="mt-1 text-xs leading-5 text-fu-muted">送信先とイベントを登録します。署名シークレットは作成時に一度だけ表示されます。</p></div>
          <form onSubmit={(e) => void create(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4 md:grid-cols-3">
            <label className="text-xs text-fu-muted">名前<input aria-label="Webhook名" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="例：社内通知連携" className={cn(inputClass, 'mt-1 w-full')} /></label>
            <label className="text-xs text-fu-muted md:col-span-2">送信先URL<input aria-label="Webhook URL" value={url} onChange={(e) => setUrl(e.target.value)} required maxLength={2048} placeholder="https://example.com/rock-webhook" className={cn(inputClass, 'mt-1 w-full')} /></label>
            <label className="text-xs text-fu-muted md:col-span-2">イベント（カンマ区切り。すべてなら *）<input aria-label="Webhookイベント" value={events} onChange={(e) => setEvents(e.target.value)} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} /></label>
            <div className="flex items-end"><Button type="submit" variant="primary" size="sm" disabled={busy}>{busy ? '作成中…' : 'Webhookを追加'}</Button></div>
          </form>
        </section>
        <div className="mt-6 border-t border-fu-line pt-5">
          {!data ? <Loading error={error} /> : data.endpoints.length === 0 ? <Empty>登録されたWebhookはありません。</Empty> : (
            <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[860px]')}>
              <thead><tr className={table.head}><th className={table.th}>名前・送信先</th><th className={table.th}>イベント</th><th className={table.th}>状態</th><th className={table.th}>最新の配信</th><th className={table.th}>操作</th></tr></thead>
              <tbody>{data.endpoints.map((ep) => (
                <tr key={ep.id} className={table.row}>
                  <td className={table.td}><p className="font-medium">{ep.name}</p><p className="mt-0.5 max-w-[260px] truncate font-mono text-xs text-fu-muted" title={ep.url}>{ep.url}</p></td>
                  <td className={table.td}><div className="flex max-w-[220px] flex-wrap gap-1">{ep.events.slice(0, 4).map((ev) => <Badge key={ev} tone="plain">{EVENT_JP[ev] ?? ev}</Badge>)}{ep.events.length > 4 && <span className="text-xs text-fu-muted">+{ep.events.length - 4}</span>}</div></td>
                  <td className={table.td}><Badge tone={ep.active ? 'green' : 'plain'}>{ep.active ? '有効' : '停止中'}</Badge></td>
                  <td className={table.td}>{ep.last_delivery ? <span className="text-xs"><Badge tone={ep.last_delivery.status === 'delivered' ? 'green' : ep.last_delivery.status === 'failed' ? 'red' : 'yellow'}>{ep.last_delivery.status === 'delivered' ? '成功' : ep.last_delivery.status === 'failed' ? '失敗' : '待機/再試行'}</Badge><span className="ml-1 text-fu-muted">{ep.last_delivery.event_type}・{ep.last_delivery.response_status ? 'HTTP ' + ep.last_delivery.response_status + '・' : ''}{ep.last_delivery.attempts}回</span></span> : <span className="text-xs text-fu-muted">なし</span>}</td>
                  <td className={table.td}><div className="flex flex-wrap gap-1"><Button size="sm" onClick={() => void testPing(ep)}>テスト送信</Button><Button size="sm" onClick={() => void toggle(ep)}>{ep.active ? '停止' : '再開'}</Button><Button size="sm" onClick={() => void rotate(ep)}>署名再発行</Button><Button size="sm" variant="outline" onClick={() => void remove(ep)}>削除</Button></div></td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      </SettingsBody>
    </section>
  );
}

type RetentionData = {
  policy: { leadArchiveDays: number; contactAnonymizeDays: number; dealArchiveDays: number; syncedActivityPurgeDays: number };
  updatedAt: string | null;
  updatedBy: string | null;
  preview: { leads: number; contacts: number; contactsWithDeals: number; deals: number; syncedActivities: number };
};

export function RetentionPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const [data, setData] = useState<RetentionData | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState(true);
  const reqSeq = useRef(0);
  const inFlightRef = useRef(false);
  const mounted = useRef(true);
  const [lead, setLead] = useState('365'); const [contact, setContact] = useState('1095'); const [deal, setDeal] = useState('730'); const [synced, setSynced] = useState('180');
  const [busy, setBusy] = useState('');
  const busyRef = useRef('');
  busyRef.current = busy;
  const loadRetention = useCallback(async (opts?: { background?: boolean }): Promise<boolean> => {
    if (opts?.background && inFlightRef.current) return false;
    const seq = ++reqSeq.current;
    inFlightRef.current = true;
    if (!opts?.background) setLoading(true);
    try {
      const next = await api<RetentionData>('GET', '/retention');
      if (!mounted.current || seq !== reqSeq.current) return false;
      setData(next);
      setError(undefined);
      setStale(false);
      setLoading(false);
      return true;
    } catch (x) {
      if (!mounted.current || seq !== reqSeq.current) return false;
      setError((x as Error).message);
      setStale(true);
      setLoading(false);
      return false;
    } finally {
      if (seq === reqSeq.current) inFlightRef.current = false;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void loadRetention();
    const timer = window.setInterval(() => {
      if (!busyRef.current && document.visibilityState === 'visible') {
        void loadRetention({ background: true });
      }
    }, 15_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !busyRef.current) {
        void loadRetention({ background: true });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadRetention]);
  useEffect(() => { if (!data) return; setLead(String(data.policy.leadArchiveDays)); setContact(String(data.policy.contactAnonymizeDays)); setDeal(String(data.policy.dealArchiveDays)); setSynced(String(data.policy.syncedActivityPurgeDays)); }, [data?.updatedAt]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy('save');
    try {
      await api('PUT', '/retention', { policy: { leadArchiveDays: Number(lead), contactAnonymizeDays: Number(contact), dealArchiveDays: Number(deal), syncedActivityPurgeDays: Number(synced) } });
      setStale(true);
      const ok = await loadRetention();
      say(ok ? 'データ保持ポリシーを保存しました。' : 'データ保持ポリシーを保存しましたが、最新状態の再読み込みに失敗しました。', !ok);
    } catch (x) { say((x as Error).message, true); } finally { setBusy(''); }
  };
  const run = async () => {
    if (!data || stale || loading) return;
    const confirmedKinds = ['leads', 'contacts', 'deals', 'syncedActivities'] as const;
    const confirmedPolicy = { ...data.policy };
    const confirmedContacts = data.preview.contactsWithDeals;
    const msg = [
      '保持ルールを今すぐ実行します。',
      `適用される保持期間（保存済み）: リード ${confirmedPolicy.leadArchiveDays}日 / 担当者 ${confirmedPolicy.contactAnonymizeDays}日 / 商談 ${confirmedPolicy.dealArchiveDays}日 / 同期メール・予定 ${confirmedPolicy.syncedActivityPurgeDays}日`,
      `・未変換リード ${data.preview.leads}件をアーカイブ`,
      `・対象担当者 ${confirmedContacts}件の個人情報を匿名化（商談関係者のメモと主担当の指定も消えます）`,
      `・完了済み商談 ${data.preview.deals}件をアーカイブ`,
      `・未記録の同期メール/予定 ${data.preview.syncedActivities}件を削除`,
      '',
      'この操作は元に戻せません。よろしいですか？',
    ].join('\n');
    if (!window.confirm(msg)) return;
    setBusy('run');
    try {
      const r = await api<{ counts: { leads: number; contacts: number; deals: number; syncedActivities: number } }>('POST', '/retention/run', {
        confirm: true,
        kinds: [...confirmedKinds],
        confirmedKinds: [...confirmedKinds],
        confirmedPolicy,
        confirmedContacts,
      });
      setStale(true);
      const ok = await loadRetention();
      say('保持ルールを実行しました：リード ' + r.counts.leads + '件・担当者 ' + r.counts.contacts + '件・商談 ' + r.counts.deals + '件・同期メール/予定 ' + r.counts.syncedActivities + '件。' + (ok ? '' : '（最新状態の再読み込みに失敗しました）'), !ok);
    } catch (x) {
      if (x instanceof ApiError && x.status === 409 && x.code === 'RETENTION_CONFLICT') {
        setStale(true);
        const ok = await loadRetention();
        say(ok ? '確認時と対象条件または件数が変わりました。最新の内容を読み直しましたので、再度確認してから実行してください。' : '確認時と対象条件または件数が変わりましたが、最新の内容の再読み込みに失敗しました。読み直してからもう一度お試しください。', true);
      } else if (x instanceof ApiError && x.status === 409 && x.code === 'LOCK_CONFLICT') {
        say('ほかの処理と重なりました。もう一度お試しください。', true);
      } else {
        say((x as Error).message, true);
      }
    } finally { setBusy(''); }
  };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Archive} title="データ保持・匿名化ポリシー" description="保持期間を過ぎたデータを、削除ではなく「アーカイブ」または「個人情報の匿名化」で扱います（未記録の同期メール・予定のみ保持期限超過後に削除）。既定では何も自動実行しません。実行は管理者が内容を確認したうえで明示的に行います。監査ログ・outboxに件数のみ記録します（顧客の保存年限・法務判断に応じて設定してください）。" />
      <SettingsBody>
        <Stale error={error} />
        {!data ? (
          <div>
            <Loading error={error} />
            {error && !loading && (
              <div className="mt-3">
                <Button size="sm" variant="outline" onClick={() => void loadRetention()}>再読み込み</Button>
              </div>
            )}
          </div>
        ) : (
          <>
            <form onSubmit={(e) => void save(e)}>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <label className="text-xs leading-5 text-fu-muted">未変換リードのアーカイブ（日）<input aria-label="リード保持日数" type="number" min={30} max={3650} value={lead} onChange={(e) => setLead(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                <label className="text-xs leading-5 text-fu-muted">担当者の匿名化（日）<input aria-label="担当者保持日数" type="number" min={180} max={3650} value={contact} onChange={(e) => setContact(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                <label className="text-xs leading-5 text-fu-muted">完了商談のアーカイブ（日）<input aria-label="商談保持日数" type="number" min={90} max={3650} value={deal} onChange={(e) => setDeal(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                <label className="text-xs leading-5 text-fu-muted">同期メール/予定の保持日数（日）<input aria-label="同期メール/予定の保持日数" type="number" min={7} max={3650} value={synced} onChange={(e) => setSynced(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
              </div>
              <div className="mt-3 flex justify-end"><Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)}>{busy === 'save' ? '保存中…' : 'ポリシーを保存'}</Button></div>
            </form>
            <div className="mt-5 rounded-fu-md border border-fu-line bg-fu-sunken p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm font-medium">現在のポリシーでの対象件数（プレビュー・未実行）</p>
                <div className="flex flex-wrap gap-1.5 text-xs"><Badge tone="plain">リード {data.preview.leads}件</Badge><Badge tone="plain">担当者 {data.preview.contactsWithDeals}件</Badge><Badge tone="plain">商談 {data.preview.deals}件</Badge><Badge tone="plain">同期メール/予定 {data.preview.syncedActivities}件</Badge></div>
              </div>
              <p className="mt-2 text-xs leading-5 text-fu-muted">担当者の匿名化は、進行中の商談の主担当または未完了タスクに紐づく担当者を除外します（同じ実行でアーカイブされる完了商談を除く。関係者のメモと主担当の指定も消去されます）。商談アーカイブは受注・失注済みのみが対象です。リードは未変換のみ対象です。同期メール/予定は商談へ記録済みの履歴を保持し、未記録のみ削除します。{data.updatedAt ? '最終更新: ' + when(data.updatedAt) + '（' + (data.updatedBy ?? '管理者') + '）' : '未設定（既定値）'}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" disabled={Boolean(busy) || stale || loading || (data.preview.leads + data.preview.contactsWithDeals + data.preview.deals + data.preview.syncedActivities === 0)} onClick={() => void run()}>{busy === 'run' ? '実行中…' : loading ? '読み込み中…' : '確認したうえで保持ルールを実行'}</Button>
                {stale && !loading && <Button size="sm" variant="outline" onClick={() => void loadRetention()}>再読み込み</Button>}
              </div>
            </div>
          </>
        )}
      </SettingsBody>
    </section>
  );
}

type ApiTokenRow = { id: string; name: string; user_id: string; user_name: string; token_prefix: string; scopes: string[]; expires_at: string; revoked_at: string | null; last_used_at: string | null; created_at: string; active: boolean; expired: boolean };

function TokensPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<{ items: ApiTokenRow[]; mcp?: { available: boolean; reason: string; message: string | null } }>('/tokens');
  const { data: users } = useData<AdminUser[]>('/admin/org/users');
  const [name, setName] = useState(''); const [userId, setUserId] = useState(''); const [days, setDays] = useState('90');
  const [secret, setSecret] = useState(''); const [busy, setBusy] = useState('');
  const create = async (e: FormEvent) => {
    e.preventDefault(); setBusy('create'); setSecret('');
    try {
      const r = await api<ApiTokenRow & { token: string }>('POST', '/tokens', { name, ...(userId ? { userId } : {}), expiresInDays: Number(days) });
      setSecret(r.token); setName(''); await reload(); say('APIトークンを発行しました。トークン文字列はこの画面に一度だけ表示します。');
    } catch (x) { say((x as Error).message, true); } finally { setBusy(''); }
  };
  const revoke = async (t: ApiTokenRow) => { if (!window.confirm(t.name + 'を失効させますか？ このトークンを使う外部クライアントは直ちにアクセスできなくなります。')) return; try { await api('DELETE', '/tokens/' + t.id); await reload(); say('APIトークンを失効させました。'); } catch (x) { say((x as Error).message, true); } };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={KeyRound} title="APIトークン" description={<>&#40;読み取り専用MCPエージェント用&#41; 発行したトークンは、紐づけた利用者の権限・閲覧範囲のまま <code>/api/mcp</code>（JSON-RPC 2.0、読み取り専用ツールのみ：現在の利用者・商談一覧/詳細・概要・取引先・予測）にアクセスできます。書き込みツールはありません。トークンはSHA-256ハッシュのみ保存し、平文は発行時に一度だけ表示します。</>} />
      <SettingsBody>
        <Stale error={error} />
        {data?.mcp?.available === false && <div role="alert" className="mb-4 rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2.5 text-xs leading-5 text-fu-warning-text">MCPは現在無効です。{data.mcp.message}</div>}
        {secret && <div role="status" className="mb-4 rounded-fu-md border border-fu-line-strong bg-fu-sunken p-3 text-xs"><p className="font-medium">APIトークン（この画面を離れると再表示できません）</p><p className="mt-1 break-all font-mono">{secret}</p><p className="mt-1 text-fu-muted">Authorization: Bearer &lt;トークン&gt; で /api/mcp にPOST（initialize → tools/list → tools/call）。</p></div>}
        <section aria-label="APIトークンを発行" className="grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)] md:gap-8">
          <div><h3 className="text-sm font-medium">トークンを発行</h3><p className="mt-1 text-xs leading-5 text-fu-muted">用途と有効日数を指定して発行します。発行直後に一度だけ平文が表示されます。</p></div>
          <form onSubmit={(e) => void create(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="text-xs text-fu-muted">トークン名<input aria-label="APIトークン名" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="例：議事録アシスタント" className={cn(inputClass, 'mt-1 w-full')} /></label>
            <label className="text-xs text-fu-muted">紐づける利用者<select aria-label="APIトークンの利用者" value={userId} onChange={(e) => setUserId(e.target.value)} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}><option value="">自分（管理者）</option>{users?.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name}（{u.role}）</option>)}</select></label>
            <label className="text-xs text-fu-muted">有効日数（1〜365）<input aria-label="APIトークン有効日数" type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
            <div className="sm:col-span-2 lg:col-span-3"><Button type="submit" variant="primary" size="sm" disabled={Boolean(busy) || data?.mcp?.available === false}>{busy === 'create' ? '発行中…' : 'トークンを発行'}</Button></div>
          </form>
        </section>
        <div className="mt-6 border-t border-fu-line pt-5">
          {!data ? <Loading error={error} /> : data.items.length === 0 ? <Empty>発行されたAPIトークンはありません。</Empty> : (
            <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[760px]')}>
              <thead><tr className={table.head}><th className={table.th}>名前</th><th className={table.th}>利用者</th><th className={table.th}>末尾</th><th className={table.th}>有効期限</th><th className={table.th}>最終使用</th><th className={table.th}>状態</th><th className={table.th}>操作</th></tr></thead>
              <tbody>{data.items.map((t) => (
                <tr key={t.id} className={table.row}>
                  <td className={cn(table.td, 'font-medium')}>{t.name}</td><td className={table.td}>{t.user_name}</td><td className={cn(table.td, 'font-mono text-xs')}>…{t.token_prefix}</td>
                  <td className={cn(table.td, 'whitespace-nowrap text-xs tabular-nums')}>{when(t.expires_at)}</td><td className={cn(table.td, 'whitespace-nowrap text-xs tabular-nums')}>{t.last_used_at ? when(t.last_used_at) : '未使用'}</td>
                  <td className={table.td}><Badge tone={t.active ? 'green' : t.revoked_at ? 'red' : 'yellow'}>{t.active ? '有効' : t.revoked_at ? '失効済み' : '期限切れ'}</Badge></td>
                  <td className={table.td}>{!t.revoked_at && <Button size="sm" variant="outline" onClick={() => void revoke(t)}>失効</Button>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      </SettingsBody>
    </section>
  );
}

type ScimSettings = { roleSyncEnabled: boolean; updatedAt: string | null; updatedBy: string | null; roles: { id: string; name: string }[]; linkedGroups: { id: string; display_name: string; role_id: string | null }[] };

function ScimSettingsPanel({ changed, say }: { changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<ScimSettings>('/admin/scim-settings');
  const [busy, setBusy] = useState(false);
  const toggle = async (enabled: boolean) => {
    if (enabled && !window.confirm('SCIMグループのメンバーシップをRockのロールへ同期します。\n・グループ表示名と一致する非管理者ロール（例：「東日本担当」）に、そのグループのメンバーのロールを変更します。\n・ロールが変わる利用者のセッションは失効します。\n・複数の対象グループに所属してロールが競合する利用者は変更しません（監査ログに記録）。\n・手動でロールを変更した利用者は自動同期の対象から外れます。\n\n有効にしますか？')) return;
    setBusy(true);
    try { await api('PUT', '/admin/scim-settings', { roleSyncEnabled: enabled }); await reload(); changed(); say('SCIMロール同期を' + (enabled ? '有効' : '無効') + 'にしました。' + (enabled ? '既存の対象グループのメンバーへ反映しました。' : '既存の同期済みロールは維持されます。')); }
    catch (x) { say((x as Error).message, true); } finally { setBusy(false); }
  };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Link2} title="SCIMグループのロール同期" description="IdPのSCIMグループをRockの営業ロールへ反映するかを設定します。既定は無効で、グループを作成・更新してもグループ情報にロール名が記録されるだけで、利用者のロールは変わりません。対応付けは「SCIMグループのdisplayName＝管理者以外のロール名（例：東日本担当）」の完全一致です。管理者ロールは同期対象外です。競合時は変更せず監査ログを残します。" />
      <SettingsBody>
        <Stale error={error} />
        {!data ? <Loading error={error} /> : (
          <>
            <div className="flex flex-wrap items-center gap-3 rounded-fu-md border border-fu-line bg-fu-sunken p-4">
              <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={data.roleSyncEnabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />SCIMグループのメンバーシップをロールへ同期する</label>
              <Badge tone={data.roleSyncEnabled ? 'green' : 'plain'}>{data.roleSyncEnabled ? '有効' : '無効（既定）'}</Badge>
              <span className="text-xs text-fu-muted">{data.updatedAt ? when(data.updatedAt) + 'に' + (data.updatedBy ?? '管理者') + 'が更新' : '未設定'}</span>
            </div>
            <div className="mt-5 grid gap-5 border-t border-fu-line pt-5 md:grid-cols-2">
              <div><p className="text-xs font-medium text-fu-muted">対応付けられるRockのロール（管理者以外）</p><div className="mt-2 flex flex-wrap gap-1.5">{data.roles.map((r) => <Badge key={r.id} tone="plain">{r.name}</Badge>)}</div></div>
              <div><p className="text-xs font-medium text-fu-muted">現在ロール名と一致しているSCIMグループ</p><p className="mt-2 text-xs leading-5 text-fu-muted">{data.linkedGroups.length ? data.linkedGroups.map((g) => g.display_name).join('、') : 'なし'}</p></div>
            </div>
          </>
        )}
      </SettingsBody>
    </section>
  );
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
    <section className="min-w-0">
      <SettingsHeader icon={SlidersHorizontal} title="カスタム項目" description="商談・取引先・担当者・リードに、定義した項目だけを追加できます。キーと種類は作成後に変えられません。無効にしても保存済みの値は残ります。" actions={<><Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button><Button size="sm" variant="primary" onClick={() => setEdit('new')}>＋ 項目を追加</Button></>} />
      <SettingsBody>
        {error && <Stale error={error} />}
        {!data ? <Loading /> : data.length === 0 ? <Empty>カスタム項目はまだありません。</Empty> : (
          <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[760px]')}>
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
      </SettingsBody>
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
          {type === 'select' && <div className="sm:col-span-2"><Field label="選択肢（1行に1つ、1〜50件）">{(p) => <textarea {...p} name="options" rows={5} defaultValue={def?.options?.join('\n')} placeholder="例: 予算確保\n稟議中\n決裁済み" className={cn(inputClass, 'min-h-[104px] resize-y')} />}</Field></div>}
          <Field label="並び順（小さいほど上）">{(p) => <input {...p} name="sort" type="number" step={1} defaultValue={def?.sort ?? 0} className={inputClass} />}</Field>
          {def && <div className="flex items-end gap-5 pb-2 sm:col-span-2"><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="required" defaultChecked={def.required} />必須にする</label><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={def.active} />有効にする</label></div>}
          {!def && <div className="flex items-end pb-2 sm:col-span-2"><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="required" />必須にする</label></div>}
        </div>
        <FormFooter error={error} busy={busy} submit="保存" onCancel={onClose} />
      </form>
    </Modal>
  );
}

type MyTokenRow = { id: string; name: string; user_id: string; scopes: string[]; expires_at: string; revoked_at: string | null; last_used_at: string | null; created_at: string; created_by_name: string | null; active: boolean; expired: boolean };

type MyTokensResponse = { items: MyTokenRow[]; total: number; limit: number; offset: number; hasMore: boolean };

function MyTokensPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const [activeOnly, setActiveOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const pageSize = 50;
  const qs = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  if (activeOnly) qs.set('activeOnly', '1');
  const { data, error, reload } = useData<MyTokensResponse>('/tokens/mine?' + qs.toString());
  const toggleActiveOnly = (next: boolean) => { setActiveOnly(next); setOffset(0); };
  const revoke = async (t: MyTokenRow) => {
    if (!window.confirm(t.name + 'を失効させますか？ このトークンを使う外部クライアントは直ちにアクセスできなくなります。')) return;
    try { await api('DELETE', '/tokens/mine/' + t.id); await reload(); say('APIトークンを失効させました。'); }
    catch (x) { say((x as Error).message, true); }
  };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={KeyRound} title="自分名義のAPIトークン" description="あなた名義で発行されたAPI/MCPトークンの一覧です（有効なトークンを優先表示）。心当たりのないトークンはここから直ちに失効できます。連携用には個人の名義ではなく専用アカウントの利用を推奨します。" actions={<><label className="flex items-center gap-1.5 text-xs text-fu-body"><input type="checkbox" checked={activeOnly} onChange={(e) => toggleActiveOnly(e.target.checked)} />有効のみ</label><Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button></>} />
      <SettingsBody>
        <Stale error={error} />
        {!data ? <Loading error={error} /> : data.items.length === 0 ? <Empty>{activeOnly ? '有効なあなた名義のAPIトークンはありません。' : 'あなた名義で発行されたAPIトークンはありません。'}</Empty> : (
          <>
            <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[720px]')}>
              <thead><tr className={table.head}><th className={table.th}>名前</th><th className={table.th}>発行者</th><th className={table.th}>範囲</th><th className={table.th}>有効期限</th><th className={table.th}>最終使用</th><th className={table.th}>状態</th><th className={table.th}>操作</th></tr></thead>
              <tbody>{data.items.map((t) => (
                <tr key={t.id} className={table.row}>
                  <td className={cn(table.td, 'font-medium')}>{t.name}</td>
                  <td className={table.td}>{t.created_by_name ?? '—'}</td>
                  <td className={cn(table.td, 'font-mono text-xs')}>{t.scopes.join(', ')}</td>
                  <td className={cn(table.td, 'whitespace-nowrap text-xs tabular-nums')}>{when(t.expires_at)}</td>
                  <td className={cn(table.td, 'whitespace-nowrap text-xs tabular-nums')}>{t.last_used_at ? when(t.last_used_at) : '未使用'}</td>
                  <td className={table.td}><Badge tone={t.active ? 'green' : t.revoked_at ? 'red' : 'yellow'}>{t.active ? '有効' : t.revoked_at ? '失効済み' : '期限切れ'}</Badge></td>
                  <td className={table.td}>{!t.revoked_at && <Button size="sm" variant="outline" onClick={() => void revoke(t)}>失効</Button>}</td>
                </tr>
              ))}</tbody>
            </table></div>
            {(offset > 0 || data.hasMore) && (
              <div className="mt-4 flex items-center justify-between text-xs text-fu-muted">
                <span>全 {data.total} 件中 {offset + 1}〜{offset + data.items.length} 件を表示</span>
                <div className="flex gap-2">
                  <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - pageSize))}>前へ</Button>
                  <Button size="sm" disabled={!data.hasMore} onClick={() => setOffset(offset + pageSize)}>次へ</Button>
                </div>
              </div>
            )}
          </>
        )}
      </SettingsBody>
    </section>
  );
}

function AuditPanel({ rev, say }: { rev: number; say: (m: string, bad?: boolean) => void }) {
  const [outcome, setOutcome] = useState('');
  const [authMethod, setAuthMethod] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [exporting, setExporting] = useState(false);
  const qs = new URLSearchParams({ limit: '100' });
  if (outcome) qs.set('outcome', outcome);
  if (authMethod) qs.set('authMethod', authMethod);
  const trimmedTokenId = tokenId.trim();
  const tokenIdValid = !trimmedTokenId || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedTokenId);
  if (trimmedTokenId && tokenIdValid) qs.set('tokenId', trimmedTokenId);
  const exportQs = new URLSearchParams(qs);
  exportQs.set('limit', '500');
  const exportCsv = async () => {
    setExporting(true);
    try {
      const r = await fetch('/api/audit/export?' + exportQs.toString(), { headers: { 'x-rock-user': currentUser() ?? '' }, credentials: 'include' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j as { error?: string }).error ?? '監査ログCSVを出力できませんでした。'); }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'audit-log.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      say('監査ログのCSVを出力しました。');
    } catch (e) {
      say((e as Error).message, true);
    } finally {
      setExporting(false);
    }
  };
  const { data, error, reload } = useData<AuditRow[]>('/audit?' + qs.toString(), { preserveDataAcross: ['outcome', 'authMethod', 'tokenId'] });
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  return (
    <section className="min-w-0">
      <SettingsHeader icon={ShieldCheck} title="監査ログ" description="更新・拒否・ログイン・取込などを新しい順に最大100件表示します。APIトークン・AI担当者による操作は認証方式とIDで画面操作と見分けられます。" actions={<><select aria-label="結果で絞り込む" value={outcome} onChange={(e) => setOutcome(e.target.value)} className={selectClass}><option value="">すべての結果</option><option value="success">成功</option><option value="denied">拒否</option><option value="failure">失敗</option></select><select aria-label="認証方式で絞り込む" value={authMethod} onChange={(e) => setAuthMethod(e.target.value)} className={selectClass}><option value="">すべての認証</option><option value="ai_worker">AI担当者</option><option value="api_token">APIトークン</option><option value="oidc">OIDC</option><option value="saml">SAML</option><option value="dev">開発</option></select><input aria-label="トークンIDで絞り込む" value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="トークンID (UUID)" className={cn(inputClass, 'w-44 font-mono text-xs')} /><Button size="sm" disabled={exporting || !tokenIdValid} onClick={() => void exportCsv()}><Download className="size-3.5" />CSV書き出し</Button><Button size="sm" onClick={() => void reload()}><RefreshCw className="size-3.5" />読み直す</Button></>} />
      <SettingsBody>
        {!tokenIdValid && <p className="mb-3 text-xs text-fu-danger-text">トークンIDはUUID形式で入力してください。</p>}
        {error && <Stale error={error} />}
        {!data ? <Loading /> : data.length === 0 ? <Empty>条件に合う監査イベントはありません。</Empty> : (
          <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[920px]')}>
            <thead><tr className={table.head}><th className={table.th}>時刻</th><th className={table.th}>実行者</th><th className={table.th}>認証</th><th className={table.th}>操作</th><th className={table.th}>対象</th><th className={table.th}>結果</th><th className={table.th}>補足</th></tr></thead>
            <tbody>{data.map((a) => { const o = OUTCOME[a.outcome] ?? { label: a.outcome, tone: 'plain' as const }; const detail = a.detail && Object.keys(a.detail).length ? JSON.stringify(a.detail) : ''; return (
              <tr key={a.id} className="border-t border-fu-line align-top">
                <td className={cn(table.td, 'py-2.5 whitespace-nowrap text-xs text-fu-muted')}>{when(a.occurred_at)}</td>
                <td className={cn(table.td, 'py-2.5 whitespace-nowrap')}>{a.auth_method === 'ai_worker' ? (a.ai_worker_name ?? a.actor_name ?? (a.actor_label || 'AI担当者')) : (a.actor_name ?? (a.actor_label || 'システム'))}</td>
                <td className={cn(table.td, 'py-2.5 whitespace-nowrap text-xs')}>{a.auth_method === 'ai_worker' ? <><Badge tone="blue">AI担当者</Badge>{a.run_id && <span className="ml-1.5 font-mono text-[11px] text-fu-muted">{a.run_id.slice(0, 12)}</span>}{a.token_id && <span className="ml-1.5 font-mono text-[11px] text-fu-muted">{a.token_id.slice(0, 8)}</span>}</> : a.auth_method === 'api_token' ? <><Badge tone="yellow">APIトークン</Badge>{a.token_id && <span className="ml-1.5 font-mono text-[11px] text-fu-muted">{a.token_id.slice(0, 8)}</span>}</> : (a.auth_method ?? '—')}</td>
                <td className={cn(table.td, 'py-2.5 font-mono text-xs')}>{a.action}{a.detail?.originKind === 'agent' && <span className="ml-1.5 inline-block align-middle"><Badge tone="blue">AI下書き</Badge></span>}</td>
                <td className={cn(table.td, 'py-2.5 text-xs text-fu-muted')}>{a.object_type}{a.object_id ? ' ' + a.object_id.slice(0, 8) : ''}</td>
                <td className={cn(table.td, 'py-2.5')}><Badge tone={o.tone}>{o.label}</Badge></td>
                <td className={cn(table.td, 'max-w-[300px] py-2.5 break-all font-mono text-[11px] text-fu-muted')}>{detail}</td>
              </tr>); })}</tbody>
          </table></div>
        )}
      </SettingsBody>
    </section>
  );
}

type OrgRole = { id: string; name: string; parent_id: string | null; is_admin: boolean; sort: number; user_count: number };
type OrgUser = { id: string; name: string; email: string | null; title: string; role_id: string; role: string; is_admin: boolean; active: boolean; sort: number };
type HandoverCounts = { deals: number; accounts: number; contacts: number; leads: number; tasks: number };
const HANDOVER_RESOURCES: { id: keyof HandoverCounts; label: string }[] = [
  { id: 'deals', label: '商談' }, { id: 'accounts', label: '取引先' }, { id: 'contacts', label: '担当者' }, { id: 'leads', label: 'リード' }, { id: 'tasks', label: '未完了タスク' },
];

function UsersPanel({ rev, changed, say }: { rev: number; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<OrgUser[]>('/admin/org/users');
  const roles = useData<OrgRole[]>('/admin/roles');
  const [edit, setEdit] = useState<OrgUser | 'new' | null>(null);
  const [busy, setBusy] = useState('');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  const toggle = async (u: OrgUser) => {
    setBusy(u.id);
    try { await api('PATCH', '/admin/users/' + u.id, { active: !u.active }); await reload(); changed(); say(u.name + 'を' + (u.active ? '無効にしました。' : '有効にしました。')); }
    catch (e) { say((e as Error).message, true); }
    finally { setBusy(''); }
  };
  return (
    <section className="min-w-0">
      <SettingsHeader icon={Users} title="利用者とロール" description="利用者の追加・氏名・役職・ロール・有効/無効を管理者が変更できます。ロール変更や無効化ではセッションを失効し、自分自身と最後の管理者は変更できません。" actions={<><Button size="sm" onClick={() => { void reload(); void roles.reload(); }}><RefreshCw className="size-3.5" />読み直す</Button><Button size="sm" variant="primary" onClick={() => setEdit('new')}><UserPlus className="size-3.5" />利用者を追加</Button></>} />
      <SettingsBody>
        {error && <Stale error={error} />}
        {roles.error && <Stale error={roles.error} />}
        {!data ? <Loading /> : (
          <div className={cn(table.wrap)}><table className={cn(table.table, 'min-w-[760px]')}>
            <thead><tr className={table.head}><th className={table.th}>氏名</th><th className={table.th}>役職</th><th className={table.th}>ロール</th><th className={table.th}>メール</th><th className={table.th}>状態</th><th className={table.th}><span className="sr-only">操作</span></th></tr></thead>
            <tbody>{data.map((u) => (<tr key={u.id} className={table.row}>
              <td className={cn(table.td, 'font-medium')}>{u.name}{u.is_admin && <span className="ml-2"><Badge tone="blue">管理者</Badge></span>}</td>
              <td className={table.td}>{u.title || '—'}</td>
              <td className={table.td}>{u.role}</td>
              <td className={cn(table.td, 'text-fu-muted')}>{u.email ?? '未設定'}</td>
              <td className={table.td}>{u.active ? <Badge tone="green">有効</Badge> : <Badge tone="red">無効</Badge>}</td>
              <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" onClick={() => setEdit(u)}><Pencil className="size-3.5" />編集</Button>{' '}<Button size="sm" disabled={busy === u.id} onClick={() => void toggle(u)}>{u.active ? '無効化' : '有効化'}</Button></td>
            </tr>))}</tbody>
          </table></div>
        )}
        {edit && roles.data && <OrgUserForm user={edit === 'new' ? null : edit} roles={roles.data} onClose={() => setEdit(null)} onSaved={async (u, verb) => { setEdit(null); await Promise.all([reload(), roles.reload()]); changed(); say('利用者「' + u.name + '」を' + verb + 'ました。'); }} />}
      </SettingsBody>
    </section>
  );
}

function OrgUserForm({ user, roles, onClose, onSaved }: { user: OrgUser | null; roles: OrgRole[]; onClose: () => void; onSaved: (u: OrgUser, verb: string) => void | Promise<void> }) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); e.stopPropagation(); const f = e.currentTarget; if (!formOk(f)) return;
    const v = new FormData(f); const name = String(v.get('name') ?? '').trim(); const title = String(v.get('title') ?? '').trim(); const roleId = String(v.get('roleId') ?? '');
    setBusy(true); setError('');
    try {
      if (user) {
        const updated = await api<OrgUser>('PATCH', '/admin/users/' + user.id, { name, title, roleId, active: v.get('active') === 'on' });
        await onSaved(updated, '更新し');
      } else {
        const email = String(v.get('email') ?? '').trim();
        const created = await api<OrgUser>('POST', '/admin/org/users', { name, title, email, roleId });
        await onSaved(created, '追加し');
      }
    } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label={user ? '利用者を編集' : '利用者を追加'} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{user ? '利用者を編集' : '利用者を追加'}</h2><CloseButton onClick={onClose} /></div>
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
          <Field label="氏名" error="氏名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} defaultValue={user?.name ?? ''} className={inputClass} />}</Field>
          <Field label="役職（任意）">{(p) => <input {...p} name="title" maxLength={100} defaultValue={user?.title ?? ''} className={inputClass} />}</Field>
          <Field label="ロール">{(p) => <select {...p} name="roleId" defaultValue={user?.role_id ?? roles.find((r) => !r.is_admin)?.id ?? roles[0]?.id} className={inputClass}>{roles.map((r) => <option key={r.id} value={r.id}>{r.name}{r.is_admin ? '（管理者）' : ''}</option>)}</select>}</Field>
          {user ? (
            <div className="flex items-end pb-2"><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={user.active} />有効にする（無効化でセッション失効）</label></div>
          ) : (
            <Field label="メールアドレス（ログイン照合に使用）" error="メールアドレスを入力してください。">{(p) => <input {...p} name="email" type="email" required maxLength={254} placeholder="例: taro@example.co.jp" className={inputClass} />}</Field>
          )}
          <p className="text-xs leading-5 text-fu-muted sm:col-span-2">ロール変更・無効化は既存のログインセッションを失効させます。自分自身の無効化・ロール変更はできません。</p>
        </div>
        <FormFooter error={error} busy={busy} submit={user ? '保存' : '追加'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

function HandoverPage({ rev, changed, say }: { rev: number; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data: users, error, reload } = useData<OrgUser[]>('/admin/org/users');
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  return (
    <section className="min-w-0">
      <SettingsHeader icon={ArrowRightLeft} title="担当の一括移管" description="異動・退職時に、移管元の担当者から進行中の商談・取引先・担当者・リードと未完了タスクを、指定した有効な利用者へまとめて移します。受注・失注済みの商談は過去実績として残すため既定では移しません。実行前に件数を確認できます（プレビューは変更しません）。" />
      <SettingsBody>
        <Stale error={error} />
        {!users ? <Loading error={error} /> : <HandoverPanel users={users} onDone={async (summary) => { await reload(); changed(); say(summary); }} />}
      </SettingsBody>
    </section>
  );
}

function HandoverPanel({ users, onDone }: { users: OrgUser[]; onDone: (summary: string) => void | Promise<void> }) {
  const [fromUserId, setFrom] = useState(''); const [toUserId, setTo] = useState('');
  const [selected, setSelected] = useState<Record<keyof HandoverCounts, boolean>>({ deals: true, accounts: true, contacts: true, leads: true, tasks: true });
  const [preview, setPreview] = useState<{ counts: HandoverCounts; resources: (keyof HandoverCounts)[] } | null>(null);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [error, setError] = useState(''); const [busy, setBusy] = useState('');
  const resources = HANDOVER_RESOURCES.filter((r) => selected[r.id]).map((r) => r.id);
  const reset = () => setPreview(null);
  const runPreview = async () => {
    setError(''); setBusy('preview');
    try { setPreview(await api('POST', '/admin/handover/preview', { fromUserId, toUserId, resources, includeClosed })); }
    catch (e) { setError((e as Error).message); setPreview(null); }
    finally { setBusy(''); }
  };
  const execute = async () => {
    setError(''); setBusy('execute');
    try {
      const r = await api<{ counts: HandoverCounts }>('POST', '/admin/handover', { fromUserId, toUserId, resources, includeClosed });
      const total = Object.values(r.counts).reduce((a, b) => a + b, 0);
      setPreview(null);
      await onDone('担当を一括移管しました（' + total + '件）。');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  return (
    <div className="max-w-3xl">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="移管元">{(p) => <select {...p} value={fromUserId} onChange={(e) => { setFrom(e.target.value); reset(); }} className={inputClass}><option value="">選択してください</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.active ? '' : '（無効）'}</option>)}</select>}</Field>
        <Field label="移管先（有効な利用者）">{(p) => <select {...p} value={toUserId} onChange={(e) => { setTo(e.target.value); reset(); }} className={inputClass}><option value="">選択してください</option>{users.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>
      </div>
      <fieldset className="mt-5 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
        <legend className="px-1 text-xs font-medium text-fu-muted">移管するもの</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">{HANDOVER_RESOURCES.map((r) => <label key={r.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected[r.id]} onChange={(e) => { setSelected((s) => ({ ...s, [r.id]: e.target.checked })); reset(); }} />{r.label}</label>)}</div>
        <label className="mt-3 flex items-center gap-2 text-xs text-fu-muted"><input type="checkbox" checked={includeClosed} onChange={(e) => { setIncludeClosed(e.target.checked); reset(); }} />受注・失注済みの商談も移す（過去の受注実績が後任に移ります）</label>
      </fieldset>
      {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={Boolean(busy) || !fromUserId || !toUserId || resources.length === 0} onClick={() => void runPreview()}>{busy === 'preview' ? '確認中…' : '件数を確認'}</Button>
        {preview && <><span className="text-[13px] text-fu-body">{HANDOVER_RESOURCES.filter((r) => preview.resources.includes(r.id)).map((r) => r.label + ' ' + preview.counts[r.id] + '件').join(' / ')}</span><Button size="sm" variant="primary" disabled={Boolean(busy)} onClick={() => void execute()}>{busy === 'execute' ? '移管中…' : 'この内容で移管する'}</Button></>}
      </div>
    </div>
  );
}
