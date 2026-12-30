import { ClipboardList, Pencil, RefreshCw } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import { APPLY_CONFIRMATION_WORDING, PARENT_UNSAVED_REASON, appliedNotice, applyBlockReason, proposalPanelDirty } from '@/lib/proposalUi';
import { when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Field, Tile, type Tone, inputClass } from '@/ui/kit';
import { NobitaTextInput } from '@/ui/NobitaField';

// ADR-0007: proposal preview/revision and explicit human-triggered apply UI (WP7). Generation never writes deal/task rows;
// only an explicit confirmed POST /proposals/:id/apply does so through the server's atomic pipeline.
export type ProposalDto = {
  id: string; dealId: string; effectKind: 'deal.update' | 'task.create'; originKind: 'rule';
  status: 'open' | 'applied' | 'rejected' | 'expired' | 'conflict' | 'superseded';
  decisionReasonCode: 'HUMAN_REJECTED' | 'REGENERATED' | null;
  baseVersion: number; fieldNames: string[]; baseValues: Record<string, unknown> | null; proposedValues: Record<string, unknown> | null;
  hiddenFields?: string[];
  reasons: string[]; derivedFromId: string | null; humanEditedFields: string[];
  expiresAt: string; createdAt: string; updatedAt: string; payloadPurgedAt: string | null; isExpired: boolean;
};

type ProposalAvailability = {
  available: boolean; tenantEnabled: boolean; syntheticDeclarationValid?: boolean; applyEnabled?: boolean;
  maxProposalsPerGeneration: number; dailyGenerationLimit: number;
};
type CurrentDealValues = { next_step?: string; next_step_due_date?: string | null };
type ProposalListResponse = { dealId: string; version: number; currentValues: CurrentDealValues; hiddenCurrentFields?: string[]; proposals: ProposalDto[] };
type ProposalGenerationResponse = { result: { created: ProposalDto[]; replaced: ProposalDto[]; unchanged: ProposalDto[] }; openProposals: ProposalDto[] };
type ProposalRejectResponse = { proposal: ProposalDto };
type ProposalRevisionResponse = { proposal: ProposalDto; supersededProposalId: string };

type Pending =
  | { kind: 'create' }
  | { kind: 'regenerate' }
  | { kind: 'reject'; id: string }
  | { kind: 'revise'; id: string }
  | { kind: 'apply'; id: string };

const MAX_INPUT_LENGTH = 5000;
const FIELD_LABEL: Record<string, string> = {
  next_step: '次の一手', next_step_due_date: '次の一手の期限', title: 'タスク名', kind: 'タスク種別', priority: '優先度', due_date: '期限',
};
const EFFECT_META: Record<ProposalDto['effectKind'], { label: string; tone: Tone }> = {
  'deal.update': { label: '商談更新', tone: 'blue' },
  'task.create': { label: 'タスク作成', tone: 'green' },
};
const STATUS_META: Record<ProposalDto['status'], { label: string; tone: Tone }> = {
  open: { label: '提示中', tone: 'blue' },
  applied: { label: '適用済み', tone: 'green' },
  rejected: { label: '却下', tone: 'plain' },
  expired: { label: '期限切れ', tone: 'yellow' },
  conflict: { label: '競合', tone: 'red' },
  superseded: { label: '置換', tone: 'plain' },
};
const KIND_LABEL: Record<string, string> = { todo: 'ToDo', call: '電話', meeting: '会議', email: 'メール' };
const PRIORITY_LABEL: Record<string, string> = { low: '低', normal: '通常', high: '高' };
type SelectOption = { value: string; label: string };
const KIND_OPTIONS: readonly SelectOption[] = [
  { value: 'todo', label: 'ToDo' }, { value: 'call', label: '電話' }, { value: 'meeting', label: '会議' }, { value: 'email', label: 'メール' },
];
const PRIORITY_OPTIONS: readonly SelectOption[] = [
  { value: 'low', label: '低' }, { value: 'normal', label: '通常' }, { value: 'high', label: '高' },
];

const fieldLabel = (field: string) => FIELD_LABEL[field] ?? field;

/** Values stored as null are shown as （なし）; missing or empty values as （未設定）. Enums use their display labels. */
function displayValue(field: string, value: unknown): string {
  if (value === null) return '（なし）';
  if (value === undefined || value === '') return '（未設定）';
  if (field === 'kind') return KIND_LABEL[String(value)] ?? String(value);
  if (field === 'priority') return PRIORITY_LABEL[String(value)] ?? String(value);
  return String(value);
}

function inputValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** open with isExpired is already past its deadline even if the stored status has not been swept yet. */
function effectiveStatus(p: ProposalDto): ProposalDto['status'] {
  return p.status === 'open' && p.isExpired ? 'expired' : p.status;
}

function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback;
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

/** Errors that mean the local list is stale. Refreshing afterwards shows the server's latest state. */
function isStaleProposalError(e: unknown): boolean {
  return e instanceof ApiError && (e.code === 'PROPOSAL_EXPIRED' || e.code === 'PROPOSAL_NOT_OPEN');
}

function isOpenHumanRevision(p: ProposalDto): boolean {
  return p.status === 'open' && !p.isExpired && (p.derivedFromId !== null || p.humanEditedFields.length > 0);
}

const HIDDEN_VALUE_LABEL = '閲覧できません';

function displayProposalValue(field: string, value: unknown, hidden: boolean): string {
  if (hidden) return HIDDEN_VALUE_LABEL;
  return displayValue(field, value);
}

function proposalHasHiddenFields(p?: ProposalDto | null): boolean {
  return p?.effectKind === 'deal.update' && (p.hiddenFields?.length ?? 0) > 0;
}

function revisionSummary(p: ProposalDto): string {
  if (!p.proposedValues) return '（値を表示できません）';
  const hiddenSet = new Set(p.hiddenFields ?? []);
  return p.fieldNames.map((f) => `${fieldLabel(f)}: ${displayProposalValue(f, p.proposedValues?.[f], hiddenSet.has(f))}`).join(' / ');
}

type RevisionConfirmation = { mode: 'create' | 'regenerate'; text: string; revisions: ProposalDto[]; changed: boolean };

function generationNotice(result: ProposalGenerationResponse['result'] | undefined): string {
  const created = result?.created?.length ?? 0;
  const replaced = result?.replaced?.length ?? 0;
  const unchanged = result?.unchanged?.length ?? 0;
  if (created === 0 && replaced === 0 && unchanged === 0) return 'テキストから作成できる提案は見つかりませんでした。入力内容を確認してください。';
  const parts: string[] = [];
  if (created > 0) parts.push(`提案を${created}件作成しました。`);
  if (replaced > 0) parts.push(`以前の提案${replaced}件は、再生成により置き換わりました。`);
  if (unchanged > 0) parts.push(`同じ内容の提案${unchanged}件は、既存の提示中の提案をそのまま表示しています（新たな保存や有効期限の延長はしていません）。`);
  parts.push('内容を確認してください。');
  return parts.join('');
}

/**
 * Loads availability once and renders nothing at all unless the server reports available=true.
 * Keeping the workspace in a child means an unavailable feature never fetches or renders proposals.
 */
type ProposalPanelProps = {
  dealId: string; dealVersion: number; dealName?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onApplied?: () => Promise<boolean | void> | boolean | void;
  parentUnsaved?: boolean;
  checkParentUnsaved?: () => boolean;
  onApplyingChange?: (applying: boolean) => void;
  externalBusy?: boolean;
};

export function ProposalPanel({ dealId, dealVersion, dealName, onDirtyChange, onApplied, parentUnsaved, checkParentUnsaved, onApplyingChange, externalBusy }: ProposalPanelProps) {
  const [availability, setAvailability] = useState<ProposalAvailability | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    api<ProposalAvailability>('GET', '/proposals/availability', undefined, ac.signal).then(
      (a) => { if (!ac.signal.aborted) setAvailability(a); },
      () => { if (!ac.signal.aborted) setAvailability(null); },
    );
    return () => ac.abort();
  }, [dealId]);
  if (availability?.available !== true) return null;
  return <ProposalWorkspace dealId={dealId} dealVersion={dealVersion} dealName={dealName} availability={availability} onDirtyChange={onDirtyChange} onApplied={onApplied} parentUnsaved={parentUnsaved} checkParentUnsaved={checkParentUnsaved} onApplyingChange={onApplyingChange} externalBusy={externalBusy} />;
}

function ProposalWorkspace({ dealId, dealVersion, dealName, availability, onDirtyChange, onApplied, parentUnsaved, checkParentUnsaved, onApplyingChange, externalBusy }: { dealId: string; dealVersion: number; dealName?: string; availability: ProposalAvailability; onDirtyChange?: (dirty: boolean) => void; onApplied?: () => Promise<boolean | void> | boolean | void; parentUnsaved?: boolean; checkParentUnsaved?: () => boolean; onApplyingChange?: (applying: boolean) => void; externalBusy?: boolean }) {
  const titleId = useId();
  const [tenantEnabled, setTenantEnabled] = useState(availability.tenantEnabled);
  const [syntheticValid, setSyntheticValid] = useState(availability.syntheticDeclarationValid !== false);
  const [applyEnabled, setApplyEnabled] = useState(availability.applyEnabled === true);
  const [applyConfirm, setApplyConfirm] = useState<{ id: string; key: string } | null>(null);
  const [text, setText] = useState('');
  const [list, setList] = useState<ProposalListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [inputError, setInputError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({});
  const [revisionConfirm, setRevisionConfirm] = useState<RevisionConfirmation | null>(null);
  const [dealUpdatedNotice, setDealUpdatedNotice] = useState(false);
  const seq = useRef(0);
  const alive = useRef(true);
  const seenDealVersion = useRef(dealVersion);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; seq.current += 1; };
  }, []);

  const refreshAvailability = useCallback(async () => {
    try {
      const a = await api<ProposalAvailability>('GET', '/proposals/availability');
      if (alive.current) {
        setTenantEnabled(a.available === true && a.tenantEnabled === true);
        setSyntheticValid(a.syntheticDeclarationValid !== false);
        setApplyEnabled(a.applyEnabled === true);
      }
    } catch {
      if (alive.current) { setTenantEnabled(false); setApplyEnabled(false); }
    }
  }, []);

  const applyProposalList = useCallback((r: ProposalListResponse) => {
    setList(r);
    setApplyConfirm((prev) => {
      if (!prev) return prev;
      const target = r.proposals.find((p) => p.id === prev.id);
      return (!target || target.status !== 'open' || target.isExpired || proposalHasHiddenFields(target)) ? null : prev;
    });
    setEditingId((prev) => {
      if (!prev) return prev;
      const target = r.proposals.find((p) => p.id === prev);
      return (!target || target.status !== 'open' || target.isExpired || proposalHasHiddenFields(target)) ? null : prev;
    });
  }, []);

  const loadProposals = useCallback(async (silent = false): Promise<boolean> => {
    const ticket = ++seq.current;
    if (!silent) { setLoading(true); setListError(''); }
    try {
      const r = await api<ProposalListResponse>('GET', `/deals/${encodeURIComponent(dealId)}/proposals`);
      if (!alive.current || ticket !== seq.current) return false;
      applyProposalList(r); setListError(''); setLoading(false);
      return true;
    } catch (e) {
      if (!alive.current || ticket !== seq.current) return false;
      setListError(errorText(e, '読み込めませんでした。')); setLoading(false);
      return false;
    }
  }, [dealId, applyProposalList]);

  useEffect(() => {
    // A different deal must never show the previous deal's proposals or draft text.
    setList(null); setListError(''); setEditingId(null); setProposalErrors({}); setNotice(''); setInputError(''); setText('');
    setRevisionConfirm(null); setDealUpdatedNotice(false);
    void loadProposals();
  }, [loadProposals]);

  useEffect(() => {
    // F2: when the deal is updated (for example by the old assistant during stage 1), refresh currentValues without clearing the draft.
    if (seenDealVersion.current === dealVersion) return;
    seenDealVersion.current = dealVersion;
    void loadProposals(true).then((ok) => { if (ok && alive.current) setDealUpdatedNotice(true); });
  }, [dealVersion, loadProposals]);

  const busy = pending !== null || externalBusy === true;
  const activeConfirmTarget = applyConfirm ? list?.proposals.find((p) => p.id === applyConfirm.id) : undefined;
  const confirming = applyConfirm !== null && Boolean(activeConfirmTarget) && !proposalHasHiddenFields(activeConfirmTarget);
  const overLimit = text.length > MAX_INPUT_LENGTH;
  const canMutate = tenantEnabled && syntheticValid;
  const hasUnsavedEdits = editingId !== null || text.trim().length > 0;
  const parentDirtyNow = parentUnsaved === true || checkParentUnsaved?.() === true;
  const applyDisabledReason = applyBlockReason({ tenantEnabled, syntheticValid, applyEnabled, busy, confirming, hasUnsavedEdits, parentUnsaved: parentDirtyNow });
  const canStartApply = applyDisabledReason === undefined;
  const canSubmitText = canMutate && !busy && !confirming && text.trim().length > 0 && !overLimit;
  useEffect(() => {
    onDirtyChange?.(proposalPanelDirty({ editingId, text, applyConfirm: confirming }));
  }, [editingId, text, confirming, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => () => { onApplyingChange?.(false); }, [onApplyingChange]);

  const clearProposalError = (id: string) => {
    setProposalErrors((prev) => { if (!(id in prev)) return prev; const next = { ...prev }; delete next[id]; return next; });
  };

  const handleTextChange = (next: string) => {
    if (confirming) return;
    setText(next);
    if (inputError) setInputError('');
    if (notice) setNotice('');
    if (revisionConfirm) setRevisionConfirm(null);
  };

  const clearText = () => { if (confirming) return; setText(''); setInputError(''); setRevisionConfirm(null); };

  const submitText = async (mode: 'create' | 'regenerate', options: { text?: string; replaceRevisionIds?: string[] } = {}) => {
    const submitted = options.text ?? text;
    if (!canMutate || busy || confirming || submitted.trim().length === 0 || submitted.length > MAX_INPUT_LENGTH) return;
    const replacing = options.replaceRevisionIds !== undefined;
    setPending({ kind: mode }); setInputError(''); setNotice('');
    if (!replacing) setRevisionConfirm(null);
    const payload = replacing ? { text: submitted, replaceRevisionIds: options.replaceRevisionIds } : { text: submitted };
    try {
      const r = await api<ProposalGenerationResponse>('POST', `/deals/${encodeURIComponent(dealId)}/proposals`, payload);
      if (!alive.current) return;
      setRevisionConfirm(null);
      setNotice(generationNotice(r?.result));
      await loadProposals(true);
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof ApiError && e.code === 'HUMAN_REVISION_EXISTS') {
        // F7/R7: keep error bodies strictly fixed (error/code/errorId) and re-fetch ALL current conflicting IDs
        // without replaceRevisionIds so a newly added revision cannot drop previously confirmed IDs and ping-pong.
        const [latest, conflicts] = await Promise.all([
          api<ProposalListResponse>('GET', `/deals/${encodeURIComponent(dealId)}/proposals`).catch(() => null),
          api<{ conflictingRevisionIds: string[] }>('POST', `/deals/${encodeURIComponent(dealId)}/proposals/conflicts`, { text: submitted }).catch(() => null),
        ]);
        if (!alive.current) return;
        if (latest) applyProposalList(latest);
        const openHumanRevisions = (latest?.proposals ?? []).filter(isOpenHumanRevision);
        const conflictIds = Array.isArray(conflicts?.conflictingRevisionIds) ? new Set(conflicts.conflictingRevisionIds.map(String)) : null;
        const revisions = conflictIds ? openHumanRevisions.filter((r) => conflictIds.has(r.id)) : [];
        if (revisions.length > 0) {
          setRevisionConfirm({ mode, text: submitted, revisions, changed: replacing });
          setInputError('');
        } else {
          setRevisionConfirm(null);
          setInputError('人間修正版の最新の状態を取得できませんでした。再読み込みしてからもう一度お試しください。');
        }
      } else if (e instanceof ApiError && e.code === 'PROPOSALS_TENANT_DISABLED') {
        // N6: a stop response makes the local tenant state stale; re-read availability and disable the UI.
        setRevisionConfirm(null);
        setInputError(errorText(e, '提案機能はこのテナントでは停止中です。'));
        await refreshAvailability();
      } else if (e instanceof ApiError && e.code === 'SYNTHETIC_ONLY_REQUIRED') {
        // R8/N11: the declaration may have expired while the panel was open; re-read availability and show the state.
        setRevisionConfirm(null);
        setInputError(errorText(e, '合成データ専用宣言が有効でないため、提案を作成できません。'));
        await refreshAvailability();
      } else {
        setInputError(errorText(e, '提案を作成できませんでした。'));
      }
    } finally {
      if (alive.current) setPending(null);
    }
  };

  const confirmReplaceRevisions = async () => {
    if (!revisionConfirm || busy) return;
    await submitText(revisionConfirm.mode, { text: revisionConfirm.text, replaceRevisionIds: revisionConfirm.revisions.map((r) => r.id) });
  };

  const cancelReplaceRevisions = () => {
    if (busy) return;
    setRevisionConfirm(null);
  };

  const rejectProposal = async (id: string) => {
    if (busy || confirming) return;
    setPending({ kind: 'reject', id }); setNotice(''); clearProposalError(id);
    try {
      await api<ProposalRejectResponse>('POST', `/proposals/${encodeURIComponent(id)}/reject`, {});
      if (!alive.current) return;
      if (editingId === id) setEditingId(null);
      setNotice('提案を却下しました。');
      await loadProposals(true);
    } catch (e) {
      if (!alive.current) return;
      setProposalErrors((prev) => ({ ...prev, [id]: errorText(e, '提案を却下できませんでした。') }));
      if (isStaleProposalError(e)) {
        if (editingId === id) setEditingId(null);
        await loadProposals(true);
      }
    } finally {
      if (alive.current) setPending(null);
    }
  };

  const reviseProposal = async (id: string, proposedValues: Record<string, unknown>) => {
    if (busy || confirming || !canMutate) return;
    const target = list?.proposals.find((p) => p.id === id);
    if (proposalHasHiddenFields(target)) { setEditingId(null); return; }
    setPending({ kind: 'revise', id }); setNotice(''); clearProposalError(id);
    try {
      await api<ProposalRevisionResponse>('POST', `/proposals/${encodeURIComponent(id)}/revision`, { proposedValues });
      if (!alive.current) return;
      setEditingId(null);
      setNotice('修正版を作成しました。元の提案は「置換」になりました。');
      await loadProposals(true);
    } catch (e) {
      if (!alive.current) return;
      setProposalErrors((prev) => ({ ...prev, [id]: errorText(e, '修正版を作成できませんでした。') }));
      // A closed, expired or disabled proposal cannot be revised: show the error on the refreshed card instead of a dead editor.
      if (isStaleProposalError(e)) { setEditingId(null); await loadProposals(true); }
      else if (e instanceof ApiError && (e.code === 'PROPOSALS_TENANT_DISABLED' || e.code === 'SYNTHETIC_ONLY_REQUIRED')) { await refreshAvailability(); }
    } finally {
      if (alive.current) setPending(null);
    }
  };

  const startApply = (id: string) => {
    if (busy || confirming || !canMutate || !applyEnabled) return;
    const target = list?.proposals.find((p) => p.id === id);
    if (proposalHasHiddenFields(target)) return;
    // H4: read the parent form's DOM-backed unsaved state at click time; it can change after the last render.
    const runtimeParentDirty = checkParentUnsaved?.() === true;
    const blocked = applyBlockReason({ tenantEnabled, syntheticValid, applyEnabled, busy, confirming, hasUnsavedEdits, parentUnsaved: runtimeParentDirty });
    if (blocked) { setProposalErrors((prev) => ({ ...prev, [id]: blocked })); return; }
    if (!canStartApply) return;
    clearProposalError(id);
    const key = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : 'apply-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    // L3: the idempotency key is retained with this confirmation; all other actions are locked until it is resolved.
    setApplyConfirm({ id, key });
  };

  const cancelApply = () => {
    if (busy) return;
    if (applyConfirm) clearProposalError(applyConfirm.id);
    setApplyConfirm(null);
  };

  const applyProposalToServer = async () => {
    if (!applyConfirm || busy) return;
    const id = applyConfirm.id; const key = applyConfirm.key;
    const target = list?.proposals.find((p) => p.id === id);
    if (!target || proposalHasHiddenFields(target)) { setApplyConfirm(null); return; }
    // H4: recheck at the confirming click as well; an edit made while the dialog was open must block the API call.
    if (checkParentUnsaved?.() === true) { setProposalErrors((prev) => ({ ...prev, [id]: PARENT_UNSAVED_REASON })); setApplyConfirm(null); return; }
    setPending({ kind: 'apply', id }); setNotice(''); clearProposalError(id);
    onApplyingChange?.(true);
    try {
      await api('POST', `/proposals/${encodeURIComponent(id)}/apply`, { idempotencyKey: key });
      if (!alive.current) return;
      // H3: refresh the parent deal/board/history before reporting success; H4 guarantees no parent draft is present here.
      const refreshed = await onApplied?.();
      if (!alive.current) return;
      setApplyConfirm(null);
      setNotice(appliedNotice(refreshed));
      await loadProposals(true);
    } catch (e) {
      if (!alive.current) return;
      setProposalErrors((prev) => ({ ...prev, [id]: errorText(e, '提案を適用できませんでした。') }));
      const code = e instanceof ApiError ? e.code : undefined;
      if (code && ['APPLY_DISABLED', 'PROPOSALS_ENV_DISABLED', 'PROPOSALS_TENANT_DISABLED', 'SYNTHETIC_ONLY_REQUIRED', 'LEGACY_ASSISTANT_ENABLED', 'SSO_SESSION_REQUIRED', 'API_TOKEN_NOT_ALLOWED', 'ORIGIN_REQUIRED', 'ORIGIN_MISMATCH'].includes(code)) {
        await refreshAvailability();
      }
      // N6: a replay already applied or a conflict means the parent deal changed on the server; refresh it before showing the refreshed proposals.
      if (code === 'PROPOSAL_ALREADY_APPLIED' || code === 'conflict') {
        await onApplied?.();
        if (!alive.current) return;
      }
      if (isStaleProposalError(e) || (code && ['PROPOSAL_ALREADY_APPLIED', 'conflict', 'UNSUPPORTED_RULE_VERSION', 'APPLY_NOT_IMPLEMENTED'].includes(code))) {
        setApplyConfirm(null);
        await loadProposals(true);
      }
    } finally {
      if (alive.current) { setPending(null); onApplyingChange?.(false); }
    }
  };

  const startEdit = (id: string) => {
    if (busy || confirming || !canMutate) return;
    const target = list?.proposals.find((p) => p.id === id);
    if (proposalHasHiddenFields(target)) return;
    setNotice(''); clearProposalError(id); setEditingId(id);
  };

  const stopEdit = (id: string) => {
    if (busy) return;
    setEditingId(null); clearProposalError(id);
  };

  return (
    <section aria-labelledby={titleId} className="mt-4 rounded-fu-lg border border-fu-line-strong bg-fu-surface p-4 shadow-fu-card">
      <div className="flex items-start gap-3">
        <Tile icon={ClipboardList} tone="blue" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={titleId} className="text-sm leading-5 font-medium tracking-[-0.01em]">保存済み提案（確認・適用）</h3>
            <Badge tone="blue">人間の明示操作のみ</Badge>
          </div>
          <p className="mt-1 text-xs leading-5 text-fu-muted">サーバーに保存された変更案を確認する専用のカードです。提案は自動では適用されません。「適用」を押して確認した場合だけ、商談・タスクに反映されます。</p>
        </div>
      </div>

      <div role="note" className="mt-3 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5">
        <p className="text-xs font-medium text-fu-body">適用は人間が内容を確認して明示的に実行します</p>
        <p className="mt-0.5 text-xs leading-5 text-fu-muted">適用は作成者本人の対話型SSOセッションに限られ、適用専用フラグ・合成データ宣言・有効なテナント制御が必要です。未保存の入力や修正版エディタを開いている間は適用できません。手動で先に商談が更新された場合などは適用されず、提案が「競合」になります。</p>
      </div>

      {!tenantEnabled && (
        <div role="status" className="mt-2 rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2.5">
          <p className="text-xs font-medium text-fu-warning-text">このテナントでは提案機能が停止中です</p>
          <p className="mt-0.5 text-xs leading-5 text-fu-warning-text">新しい提案の作成・修正版の作成・適用はできません。保存済みの提案の閲覧と却下は引き続き行えます。</p>
          <div className="mt-2"><Button type="button" size="sm" disabled={busy} onClick={() => { void refreshAvailability(); void loadProposals(true); }}><RefreshCw className="size-3.5" aria-hidden="true" />停止・再開の状態を再確認</Button></div>
        </div>
      )}
      {tenantEnabled && !syntheticValid && (
        <div role="status" className="mt-2 rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2.5">
          <p className="text-xs font-medium text-fu-warning-text">合成データ専用宣言が有効ではありません</p>
          <p className="mt-0.5 text-xs leading-5 text-fu-warning-text">新しい提案の作成・修正版の作成・適用はできません。保存済みの提案の閲覧と却下は引き続き行えます。</p>
          <div className="mt-2"><Button type="button" size="sm" disabled={busy} onClick={() => { void refreshAvailability(); void loadProposals(true); }}><RefreshCw className="size-3.5" aria-hidden="true" />状態を再確認</Button></div>
        </div>
      )}
      {tenantEnabled && syntheticValid && !applyEnabled && (
        <div role="status" className="mt-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-xs leading-5 text-fu-body">
          適用専用フラグ（ROCK_P0_3_APPLY_ENABLED）がOFFのため、この環境では提案を適用できません。閲覧・生成・却下・修正版の作成は引き続き利用できます。
        </div>
      )}

      {dealUpdatedNotice && (
        <div role="status" className="mt-2 flex flex-wrap items-center gap-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-body">
          <span className="min-w-0 flex-1">商談が更新されたため、現在値を再読み込みしました。生成時の値と現在値を比べて確認してください。</span>
          <Button type="button" size="sm" disabled={busy} onClick={() => setDealUpdatedNotice(false)}>確認しました</Button>
        </div>
      )}

      <div className="mt-4 border-t border-fu-line pt-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <h4 className="text-[13px] font-medium">貼付テキストから提案を作成</h4>
          <span className="text-[11px] text-fu-muted">最大5,000文字・作成した提案はサーバーに保存されます</span>
        </div>
        <div className="mt-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-body">
          <p>貼付テキストの全文と理由引用は保存しません。ただし、提案値（次の一手・タスク名など）には貼付文の一部がそのまま含まれる場合があります。実際の顧客情報は貼り付けないでください</p>
          <p className="mt-1 text-[11px] leading-4 text-fu-muted">この機能は合成データ専用です。1回の作成で最大{availability.maxProposalsPerGeneration}件、1日{availability.dailyGenerationLimit}回まで作成できます。</p>
        </div>
        <NobitaTextInput
          ariaLabel="貼付テキスト"
          value={text}
          onChange={handleTextChange}
          maxLength={MAX_INPUT_LENGTH}
          placeholder={'例：次回: 見積書を送付する\n次の一手期限: 2027-01-15\nタスク[電話]: 見積の前提を確認する 【至急】'}
          minHeight="88px"
          className="mt-2"
          disabled={!canMutate || busy || confirming}
        />
        <p className="mt-1 text-[11px] leading-4 text-fu-muted">タスクは「タスク[電話]: …」のように種別を明示します（電話・会議・メール・ToDo）。優先度は「【至急】」または「優先度:高」と書いたときだけ高になります。日付は年付きの日付・「M月D日」・「今日・明日」等を解釈します（和暦や2桁年、「1/20」や年の離れた月日は解釈しません）。最初の日付候補が過去日・無効日などの場合は期限を提案しません。</p>
        {overLimit && <p className="mt-1 text-xs leading-5 text-fu-negative-text">5,000文字を超えているため作成できません。テキストを減らしてください（現在 {text.length.toLocaleString('ja-JP')} 文字）。</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="primary" disabled={!canSubmitText} onClick={() => void submitText('create')}>
            {pending?.kind === 'create' ? '提案を作成中…' : '提案を作成'}
          </Button>
          <Button type="button" size="sm" disabled={!canSubmitText} onClick={() => void submitText('regenerate')}>
            {pending?.kind === 'regenerate' ? '再生成中…' : '再生成'}
          </Button>
          {text !== '' && <Button type="button" size="sm" disabled={busy || confirming} onClick={clearText}>クリア</Button>}
        </div>
        {canMutate && text.trim() === '' && !busy && (
          <p className="mt-1.5 text-xs leading-5 text-fu-muted">貼付テキストが空のため、提案の作成と再生成はできません。再生成するには入力欄にテキストを入力してください。</p>
        )}
        {canMutate && pending?.kind === 'regenerate' && <p role="status" className="mt-2 text-xs leading-5 text-fu-muted">入力欄のテキストで提案を再生成しています…</p>}
        {pending?.kind === 'create' && <p role="status" className="mt-2 text-xs leading-5 text-fu-muted">提案を作成しています…</p>}
        {inputError && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{inputError}</p>}
        {notice && !inputError && <p role="status" className="mt-2 rounded-fu-md bg-fu-positive-soft px-3 py-2 text-xs leading-5 text-fu-positive-text">{notice}</p>}
        {revisionConfirm && (
          <div key={revisionConfirm.revisions.map((r) => r.id).join(':') + (revisionConfirm.changed ? ':changed' : '')} role="alertdialog" aria-label="人間修正版の置き換え確認" className="mt-2 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-3 py-2.5 text-xs leading-5 text-fu-warning-text">
            <p className="font-medium">人間修正版があります。再生成すると、表示中の修正版は「再生成による却下」として置き換わります。</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {revisionConfirm.revisions.map((r) => (
                <li key={r.id} className="break-words"><span className="font-medium">{EFFECT_META[r.effectKind].label}</span>（修正項目: {r.humanEditedFields.map(fieldLabel).join('、') || '（なし）'}）: {revisionSummary(r)}</li>
              ))}
            </ul>
            {revisionConfirm.changed && <p role="alert" className="mt-1 font-medium">修正版が更新されました。表示中の版だけを置き換えます。内容を確認してください。</p>}
            <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="sm" disabled={busy} autoFocus onClick={cancelReplaceRevisions}>やめる</Button>
              <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void confirmReplaceRevisions()}>{busy ? '再生成中…' : '表示中の修正版を置き換えて再生成'}</Button>
            </div>
          </div>
        )}
      </div>

      {applyConfirm && (() => {
        const target = list?.proposals.find((p) => p.id === applyConfirm.id);
        if (!target || proposalHasHiddenFields(target)) return null;
        const applying = pending?.kind === 'apply' && pending.id === target.id;
        const currentValues = list?.currentValues;
        const hiddenCurrentSet = new Set(list?.hiddenCurrentFields ?? []);
        const hiddenTargetSet = new Set(target.hiddenFields ?? []);
        return (
          <div role="alertdialog" aria-label="提案の適用確認" className="mt-3 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-3 py-2.5 text-xs leading-5">
            <p className="font-medium text-fu-warning-text">この提案を商談・タスクへ適用しますか？</p>
            <p className="mt-1 text-fu-warning-text">対象商談: <span className="font-medium">{dealName ?? '（この商談）'}</span>／効果: <span className="font-medium">{EFFECT_META[target.effectKind]?.label ?? target.effectKind}</span></p>
            <p className="mt-1 font-medium text-fu-warning-text">{APPLY_CONFIRMATION_WORDING}</p>
            {target.baseValues && target.proposedValues && (
              <div className="mt-2 overflow-x-auto rounded-fu-md border border-fu-warning/20 bg-fu-surface">
                <table className="w-full min-w-[430px] table-fixed border-collapse text-left text-xs leading-5"><caption className="sr-only">適用前の現在値・生成時の値・提案値</caption><thead><tr className="border-b border-fu-line bg-fu-sunken text-[11px] text-fu-muted"><th scope="col" className="w-[22%] px-2 py-1.5 font-medium">項目</th><th scope="col" className="px-2 py-1.5 font-medium">現在値</th><th scope="col" className="px-2 py-1.5 font-medium">生成時の値</th><th scope="col" className="px-2 py-1.5 font-medium">提案値</th></tr></thead><tbody>
                  {target.fieldNames.map((field) => (
                    <tr key={field} className="border-b border-fu-line last:border-b-0 align-top"><th scope="row" className="px-2 py-1.5 align-top font-medium text-fu-body">{fieldLabel(field)}</th><td className="break-words whitespace-pre-wrap px-2 py-1.5 align-top text-fu-body">{target.effectKind === 'task.create' ? '（新規タスク）' : displayProposalValue(field, field === 'next_step' ? currentValues?.next_step : currentValues?.next_step_due_date, hiddenCurrentSet.has(field))}</td><td className="break-words whitespace-pre-wrap px-2 py-1.5 align-top text-fu-body">{target.effectKind === 'task.create' ? '（新規タスク）' : displayProposalValue(field, target.baseValues?.[field], hiddenTargetSet.has(field))}</td><td className="break-words whitespace-pre-wrap px-2 py-1.5 align-top font-medium text-fu-ink">{displayProposalValue(field, target.proposedValues?.[field], hiddenTargetSet.has(field))}</td></tr>
                  ))}
                </tbody></table>
              </div>
            )}
            <p className="mt-1 text-fu-warning-text">適用すると提案の内容が商談・タスクに保存され、提案は「適用済み」になります。誤って適用した場合は通常の商談編集やタスクのアーカイブで訂正し、監査ログに残してください。</p>
            {proposalErrors[target.id] && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-fu-negative-text">{proposalErrors[target.id]}</p>}
            <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="sm" disabled={applying} autoFocus onClick={cancelApply}>やめる</Button>
              <Button type="button" size="sm" variant="primary" disabled={applying} onClick={() => void applyProposalToServer()}>{applying ? '適用中…' : 'この内容で適用する'}</Button>
            </div>
          </div>
        );
      })()}

      <div className="mt-4 border-t border-fu-line pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[13px] font-medium">保存済みの提案</h4>
          {list && <span className="text-xs text-fu-muted tabular-nums">{list.proposals.length}件{loading ? '・更新中…' : ''}</span>}
        </div>
        {listError && (
          <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">
            <span className="min-w-0 flex-1">保存済みの提案を読み込めませんでした：{listError}</span>
            <Button type="button" size="sm" disabled={loading} onClick={() => void loadProposals()}><RefreshCw className="size-3.5" aria-hidden="true" />{loading ? '読み込み中…' : '再読み込み'}</Button>
          </div>
        )}
        {loading && list === null && !listError && <p role="status" className="mt-2 rounded-fu-md bg-fu-sunken px-3 py-4 text-center text-xs text-fu-muted">保存済みの提案を読み込んでいます…</p>}
        {list && list.proposals.length === 0 && (
          <div className="mt-2"><Empty>{canMutate ? '保存済みの提案はまだありません。貼付テキストを入力して「提案を作成」すると、ここに表示されます。' : '保存済みの提案はまだありません。'}</Empty></div>
        )}
        {list && list.proposals.length > 0 && (
          <div className="mt-2 space-y-3" aria-busy={loading}>
            {list.proposals.map((p) => (
              <ProposalCard
                key={p.id}
                proposal={p}
                currentValues={list.currentValues}
                hiddenCurrentFields={list.hiddenCurrentFields}
                currentVersion={list.version}
                tenantEnabled={canMutate}
                pending={pending}
                editing={editingId === p.id}
                error={proposalErrors[p.id]}
                onReject={(id) => void rejectProposal(id)}
                onStartEdit={startEdit}
                onCancelEdit={stopEdit}
                onRevise={(id, values) => void reviseProposal(id, values)}
                canApply={canStartApply}
                applyDisabledReason={applyDisabledReason}
                applying={pending?.kind === 'apply' && pending.id === p.id}
                locked={confirming}
                onStartApply={startApply}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

type ProposalCardProps = {
  proposal: ProposalDto;
  currentValues: CurrentDealValues;
  hiddenCurrentFields?: string[];
  currentVersion: number;
  tenantEnabled: boolean;
  pending: Pending | null;
  editing: boolean;
  error?: string;
  onReject: (id: string) => void;
  onStartEdit: (id: string) => void;
  onCancelEdit: (id: string) => void;
  onRevise: (id: string, proposedValues: Record<string, unknown>) => void;
  canApply: boolean;
  applyDisabledReason?: string;
  applying: boolean;
  locked: boolean;
  onStartApply: (id: string) => void;
};

function ProposalCard({ proposal: p, currentValues, hiddenCurrentFields, currentVersion, tenantEnabled, pending, editing, error, onReject, onStartEdit, onCancelEdit, onRevise, canApply, applyDisabledReason, applying, locked, onStartApply }: ProposalCardProps) {
  const busy = pending !== null;
  const controlsLocked = busy || locked;
  const rejecting = pending?.kind === 'reject' && pending.id === p.id;
  const revising = pending?.kind === 'revise' && pending.id === p.id;
  const actionable = p.status === 'open' && !p.isExpired;
  const status = effectiveStatus(p);
  const statusMeta = STATUS_META[status];
  const effect = EFFECT_META[p.effectKind] ?? { label: p.effectKind, tone: 'plain' as Tone };
  const purged = p.payloadPurgedAt !== null;
  const isRevision = p.derivedFromId !== null || p.humanEditedFields.length > 0;
  const hiddenSet = new Set(p.hiddenFields ?? []);
  const hiddenCurrentSet = new Set(hiddenCurrentFields ?? []);
  const hasHiddenFields = p.effectKind === 'deal.update' && hiddenSet.size > 0;
  const hasValues = !purged && p.baseValues !== null && p.proposedValues !== null;
  const editorOpen = editing && actionable;
  const nextStepOnly = hasValues && p.fieldNames.includes('next_step') && !p.fieldNames.includes('next_step_due_date');

  return (
    <article aria-label={`${effect.label}の提案（${statusMeta.label}）`} className={cn('rounded-fu-md border bg-fu-surface p-3', actionable ? 'border-fu-line-strong shadow-fu-card' : 'border-fu-line')}>
      <header className="flex flex-wrap items-center gap-1.5">
        <Badge tone={effect.tone}>{effect.label}</Badge>
        <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
        {isRevision && <Badge tone="yellow">人間修正版</Badge>}
        {purged && <Badge tone="plain">パージ済み</Badge>}
        <span className="ml-auto text-[11px] text-fu-muted">対象版 v{p.baseVersion}・生成元: ルール</span>
      </header>

      <dl className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <div className="flex items-center gap-1">
          <dt className="text-fu-muted">作成日時:</dt>
          <dd className="tabular-nums"><time dateTime={p.createdAt}>{when(p.createdAt)}</time></dd>
        </div>
        <div className={cn('flex items-center gap-1', status === 'open' && 'rounded-full bg-fu-warning-soft px-2 py-0.5 font-medium text-fu-warning-text')}>
          <dt className={cn(status !== 'open' && 'text-fu-muted')}>有効期限:</dt>
          <dd className="tabular-nums"><time dateTime={p.expiresAt}>{when(p.expiresAt)}</time></dd>
        </div>
        {status === 'open' && <span className="text-[11px] text-fu-warning-text">期限が近づくまでに内容を確認してください</span>}
      </dl>

      {p.decisionReasonCode === 'REGENERATED' && (
        <p className="mt-2 text-xs leading-5 text-fu-muted">この提案は、内容の異なる提案が再生成されたため置き換えられました（再生成による却下）。</p>
      )}

      {purged && (
        <p className="mt-2 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-muted">パージ済み：保持期限により、この提案の生成時の値・提案値・理由は表示できません。</p>
      )}

      {isRevision && (
        <div className="mt-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-body">
          <p className="font-medium">人間修正版の根拠</p>
          <p className="mt-0.5">この提案の根拠は元提案の根拠（人間が値を修正）です。表示している値は修正後に保存された値であり、元提案の根拠が修正後の値を裏付けるものではありません。</p>
          <p className="mt-1">人間が修正した項目: <span className="font-medium">{p.humanEditedFields.length > 0 ? p.humanEditedFields.map((f) => `${fieldLabel(f)}（${f}）`).join('、') : '（なし）'}</span></p>
          {p.derivedFromId !== null && <p className="mt-0.5 break-all">元提案ID: <span className="font-mono">{p.derivedFromId}</span></p>}
        </div>
      )}

      {!purged && p.reasons.length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-medium text-fu-body">理由</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs leading-5 text-fu-body marker:text-fu-muted">
            {p.reasons.map((reason, i) => <li key={i} className="break-words">{reason}</li>)}
          </ul>
        </div>
      )}

      {!purged && (
        hasValues ? (
          <>
            <div className="mt-2 overflow-x-auto rounded-fu-md border border-fu-line">
              <table className="w-full min-w-[430px] table-fixed border-collapse text-left text-xs">
                <caption className="sr-only">{effect.label}の現在値・生成時の値・提案値</caption>
                <thead className="bg-fu-sunken text-fu-muted">
                  <tr>
                    <th scope="col" className="w-[22%] px-2.5 py-2 font-medium">項目</th>
                    <th scope="col" className="px-2.5 py-2 font-medium">現在値</th>
                    <th scope="col" className="px-2.5 py-2 font-medium">生成時の値</th>
                    <th scope="col" className="px-2.5 py-2 font-medium">{isRevision ? '提案値（修正後保存値）' : '提案値'}</th>
                  </tr>
                </thead>
                <tbody>
                  {p.fieldNames.map((field) => {
                    const baseHidden = p.effectKind === 'deal.update' && hiddenSet.has(field);
                    const proposedHidden = p.effectKind === 'deal.update' && hiddenSet.has(field);
                    const curHidden = p.effectKind === 'deal.update' && hiddenCurrentSet.has(field);
                    return (
                      <tr key={field} className="border-t border-fu-line align-top">
                        <th scope="row" className="break-words px-2.5 py-2 font-medium text-fu-body">{fieldLabel(field)}</th>
                        <td className={cn('break-words whitespace-pre-wrap px-2.5 py-2', curHidden ? 'text-fu-muted' : 'text-fu-body')}>{p.effectKind === 'task.create' ? '（新規タスク）' : displayProposalValue(field, field === 'next_step' ? currentValues.next_step : currentValues.next_step_due_date, curHidden)}</td>
                        <td className={cn('break-words whitespace-pre-wrap px-2.5 py-2', baseHidden || p.baseValues?.[field] === undefined || p.baseValues?.[field] === null || p.baseValues?.[field] === '' ? 'text-fu-muted' : 'text-fu-body')}>{p.effectKind === 'task.create' ? '（新規タスク）' : displayProposalValue(field, p.baseValues?.[field], baseHidden)}</td>
                        <td className={cn('break-words whitespace-pre-wrap px-2.5 py-2', proposedHidden ? 'text-fu-muted' : 'font-medium text-fu-ink')}>{displayProposalValue(field, p.proposedValues?.[field], proposedHidden)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-1 text-[11px] leading-4 text-fu-muted">現在値はこの一覧を読み込んだ時点の商談の値、生成時の値は提案を作成した時点の基準値です。</p>
          </>
        ) : (
          <p className="mt-2 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-muted">生成時の値と提案値は表示できません。</p>
        )
      )}

      {p.effectKind === 'deal.update' && p.status === 'open' && p.baseVersion !== currentVersion && (
        <p role="alert" className="mt-2 rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">商談は生成時から更新されています（生成時の版 v{p.baseVersion} → 現在の版 v{currentVersion}）。現在値と生成時の値を確認してください。</p>
      )}

      {nextStepOnly && <p className="mt-2 text-xs leading-5 text-fu-muted">「次の一手」のみの提案です。次の一手の期限は変更されません。現在の次の一手期限: <span className="font-medium text-fu-body">{displayProposalValue('next_step_due_date', currentValues.next_step_due_date, hiddenCurrentSet.has('next_step_due_date'))}</span></p>}
      {actionable && hasHiddenFields && (
        <p role="note" className="mt-2 rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-muted">閲覧できない項目を含むため、修正・適用はできません（却下のみ可能です）。</p>
      )}
      {actionable && !hasHiddenFields && (p.effectKind === 'deal.update' || p.effectKind === 'task.create') && <p className="mt-2 text-[11px] leading-4 text-fu-muted">適用すると「{EFFECT_META[p.effectKind]?.label ?? p.effectKind}」が実行されます。{p.effectKind === 'task.create' ? '同じ商談・本人に同名の未完了タスクがある場合は競合になります。' : '先に商談が更新されている場合は競合になります。'}旧ルール版で生成された提案は適用できません（再生成してください）。</p>}

      {actionable && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-fu-line pt-3">
          {!hasHiddenFields && (
            <Button type="button" size="sm" variant="primary" disabled={controlsLocked || !canApply} title={applyDisabledReason} onClick={() => onStartApply(p.id)}>{applying ? '適用中…' : '適用'}</Button>
          )}
          <Button type="button" size="sm" variant="outline" className="text-fu-negative-text" disabled={controlsLocked} onClick={() => onReject(p.id)}>{rejecting ? '却下中…' : '却下'}</Button>
          {!hasHiddenFields && !editorOpen && (
            <Button type="button" size="sm" disabled={controlsLocked || !tenantEnabled} title={!tenantEnabled ? '提案機能が停止中のため、修正版は作成できません。' : undefined} onClick={() => onStartEdit(p.id)}>
              <Pencil className="size-3.5" aria-hidden="true" />編集して修正版を作成
            </Button>
          )}
        </div>
      )}

      {editorOpen && !hasHiddenFields && (
        <RevisionEditor
          key={p.id}
          proposal={p}
          submitting={revising}
          disabled={busy}
          submitDisabledReason={!tenantEnabled ? '提案機能が停止中か合成データ専用宣言が無効なため送信できません。入力内容は保持されます。再開・有効化後に送信できます。' : undefined}
          error={error}
          onSubmit={(values) => onRevise(p.id, values)}
          onCancel={() => onCancelEdit(p.id)}
        />
      )}

      {error && !editorOpen && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
    </article>
  );
}

type RevisionEditorProps = {
  proposal: ProposalDto;
  submitting: boolean;
  disabled: boolean;
  submitDisabledReason?: string;
  error?: string;
  onSubmit: (proposedValues: Record<string, unknown>) => void;
  onCancel: () => void;
};

/** Edits exactly the fields the proposal already has. Every one of them is sent back; no key is added or dropped. */
function RevisionEditor({ proposal, submitting, disabled, submitDisabledReason, error, onSubmit, onCancel }: RevisionEditorProps) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const field of proposal.fieldNames) initial[field] = inputValue(proposal.proposedValues?.[field]);
    return initial;
  });

  const setField = (field: string, next: string) => setValues((prev) => ({ ...prev, [field]: next }));
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (disabled || submitting || Boolean(submitDisabledReason)) return;
    const proposedValues: Record<string, unknown> = {};
    for (const field of proposal.fieldNames) proposedValues[field] = values[field] ?? '';
    onSubmit(proposedValues);
  };

  return (
    <form noValidate aria-label="修正版エディタ" onSubmit={submit} className="mt-3 rounded-fu-md border border-fu-line-strong bg-fu-sunken p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="text-[13px] font-medium">修正版エディタ</h5>
        <Badge tone="yellow">人間修正版を作成</Badge>
      </div>
      <p className="mt-1 text-xs leading-5 text-fu-muted">元の提案の値を編集して、修正版を新しい提案として保存します。項目の追加・削除はできません。保存すると元の提案は「置換」になり、有効期限は元の提案から延長されません。</p>
      {submitDisabledReason && <p role="status" className="mt-2 rounded-fu-md border border-fu-warning/25 bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">{submitDisabledReason}</p>}
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {proposal.fieldNames.map((field) => (
          <div key={field} className={cn((field === 'next_step' || field === 'title') && 'sm:col-span-2')}>
            <RevisionField field={field} value={values[field] ?? ''} disabled={disabled} onChange={(next) => setField(field, next)} />
          </div>
        ))}
      </div>
      {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button type="button" size="sm" disabled={disabled} onClick={onCancel}>やめる</Button>
        <Button type="submit" size="sm" variant="primary" disabled={disabled || Boolean(submitDisabledReason) || submitting}>{submitting ? '修正版を作成中…' : '修正版を作成'}</Button>
      </div>
    </form>
  );
}

function RevisionField({ field, value, disabled, onChange }: { field: string; value: string; disabled: boolean; onChange: (value: string) => void }) {
  const label = fieldLabel(field);
  if (field === 'next_step') {
    return (
      <Field label={label} error="500文字以内で入力してください。">
        {(p) => <textarea {...p} value={value} onChange={(e) => onChange(e.target.value)} maxLength={500} rows={3} disabled={disabled} autoComplete="off" className={cn(inputClass, 'h-auto min-h-[80px] resize-y py-2 leading-5')} />}
      </Field>
    );
  }
  if (field === 'next_step_due_date' || field === 'due_date') {
    return (
      <Field label={label} error="日付を入力してください。">
        {(p) => <input {...p} type="date" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={inputClass} />}
      </Field>
    );
  }
  if (field === 'title') {
    return (
      <Field label={label} error="150文字以内で入力してください。">
        {(p) => <input {...p} type="text" value={value} onChange={(e) => onChange(e.target.value)} maxLength={150} disabled={disabled} autoComplete="off" className={inputClass} />}
      </Field>
    );
  }
  if (field === 'kind' || field === 'priority') {
    const options = field === 'kind' ? KIND_OPTIONS : PRIORITY_OPTIONS;
    const valid = options.some((o) => o.value === value);
    return (
      <Field label={label} error="選択してください。">
        {(p) => (
          <select {...p} value={valid ? value : ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={inputClass}>
            {!valid && <option value="" disabled>選択してください</option>}
            {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        )}
      </Field>
    );
  }
  // Defensive fallback: any future allow-listed canonical field still stays editable and is posted back under its own key.
  return (
    <Field label={`${label}（${field}）`} error="入力してください。">
      {(p) => <input {...p} type="text" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} autoComplete="off" className={inputClass} />}
    </Field>
  );
}
