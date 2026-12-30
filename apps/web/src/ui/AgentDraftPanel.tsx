import { Bot, FileText, History, Pencil } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Field, type Tone, inputClass } from '@/ui/kit';
import { NobitaTextInput } from '@/ui/NobitaField';

export type AgentEvidenceRefDto = {
  ref: string;
  kind: 'note_document' | 'deal_event';
  id: string;
  cited: boolean;
  version?: number;
  title?: string;
  eventKind?: string;
  createdAt?: string;
};

export type AgentDraftDto = {
  id: string;
  dealId: string;
  dealName: string;
  accountName: string;
  effectKind: 'deal.update' | 'task.create';
  originKind: 'agent';
  status: 'open' | 'applied' | 'rejected' | 'expired' | 'conflict' | 'superseded';
  decisionReasonCode: 'HUMAN_REJECTED' | 'REGENERATED' | null;
  aiWorkerId: string;
  aiWorkerName: string;
  baseVersion: number;
  fieldNames: string[];
  baseValues: Record<string, unknown> | null;
  proposedValues: Record<string, unknown> | null;
  evidenceVisible: boolean;
  evidenceRefs: AgentEvidenceRefDto[];
  evidenceReadAt: string | null;
  fieldRestricted: boolean;
  premiseChanged: boolean;
  derivedFromId: string | null;
  humanEditedFields: string[];
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  payloadPurgedAt: string | null;
  isExpired: boolean;
};

type AgentDraftListResponse = {
  dealId: string;
  dealName: string;
  accountName: string;
  version: number;
  currentValues: { next_step?: string; next_step_due_date?: string | null };
  hiddenCurrentFields?: string[];
  canRevise: boolean;
  canApply: boolean;
  blockReason: string | null;
  drafts: AgentDraftDto[];
};

const FIELD_LABEL: Record<string, string> = {
  next_step: '次の一手',
  next_step_due_date: '次の一手の期限',
  title: 'タスク名',
  kind: 'タスク種別',
  priority: '優先度',
  due_date: '期限',
};
const TASK_KIND_LABEL: Record<string, string> = { todo: 'ToDo', call: '電話', meeting: '会議', email: 'メール' };
const PRIORITY_LABEL: Record<string, string> = { low: '低', normal: '通常', high: '高' };
const ACT_KIND_LABEL: Record<string, string> = { note: 'メモ', call: '電話', meeting: '面談', email: 'メール' };
const STATUS_META: Record<AgentDraftDto['status'], { label: string; tone: Tone }> = {
  open: { label: '提示中', tone: 'blue' },
  applied: { label: '確定済み', tone: 'green' },
  rejected: { label: '却下', tone: 'plain' },
  expired: { label: '期限切れ', tone: 'yellow' },
  conflict: { label: '前提変更（クローズ）', tone: 'red' },
  superseded: { label: '修正前（置換済み）', tone: 'plain' },
};
const BLOCK_REASON_LABEL: Record<string, string> = {
  AI_WORKER_TRIAL_FLAG_OFF: 'AI担当者試行フラグがOFFのため、確定・修正はできません（閉じる操作は可能です）。',
  PROPOSALS_TENANT_DISABLED: '提案機能が停止中のため、確定・修正はできません（閉じる操作は可能です）。',
  AI_WORKER_TRIAL_ENV_BLOCKED: '環境条件（合成データ宣言・緊急停止解除・外部AI/MCP無効）を満たしていないため、確定・修正はできません。',
  AI_WORKER_TRIAL_ENDED: '試行は終了しているため、確定・修正はできません。',
  AI_WORKER_INCIDENT_STOPPED: 'AI担当者が事故停止中のため、確定・修正はできません（閉じる操作は可能です）。',
  AI_WORKER_TRIAL_STAGE_BLOCKED: '現在は確定できる段階（段階3）ではないため、確定・修正はできません。',
  AI_WORKER_TRIAL_EXPIRED: '試行の有効期限が切れているため、確定・修正はできません。',
};

function displayValue(field: string, value: unknown): string {
  if (value === null) return '（なし）';
  if (value === undefined || value === '') return '（未設定）';
  if (field === 'kind') return TASK_KIND_LABEL[String(value)] ?? String(value);
  if (field === 'priority') return PRIORITY_LABEL[String(value)] ?? String(value);
  return String(value);
}

function effectiveStatus(d: AgentDraftDto): AgentDraftDto['status'] {
  return d.status === 'open' && d.isExpired ? 'expired' : d.status;
}

function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback;
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

type Props = {
  dealId: string;
  dealVersion: number;
  refreshToken?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onApplyingChange?: (applying: boolean) => void;
  parentUnsaved?: boolean;
  checkParentUnsaved?: () => boolean;
  onApplied?: () => Promise<boolean | void> | boolean | void;
  onChanged?: () => void;
  externalBusy?: boolean;
  onOpenDocument?: (docId: string) => void;
  onJumpTimeline?: (eventId: string) => void;
};

const NON_RETRYABLE_AGENT_CODES = new Set([
  'PROPOSAL_EXPIRED', 'PROPOSAL_NOT_OPEN', 'PROPOSAL_ALREADY_APPLIED',
  'PREMISE_CHANGED', 'CONFLICT', 'conflict', 'EVIDENCE_UNAVAILABLE', 'FIELD_RESTRICTED',
  'AI_WORKER_INCIDENT_STOPPED', 'AI_WORKER_TRIAL_STAGE_BLOCKED', 'AI_WORKER_TRIAL_EXPIRED',
  'AI_WORKER_TRIAL_ENDED', 'AI_WORKER_TRIAL_FLAG_OFF', 'PROPOSALS_TENANT_DISABLED',
  'INVALID_VALUE', 'INVALID_EVIDENCE', 'NOT_FOUND',
  'APPLY_DISABLED', 'PROPOSALS_ENV_DISABLED', 'SYNTHETIC_ONLY_REQUIRED', 'LEGACY_ASSISTANT_ENABLED',
]);

/**
 * Dedicated review/revision/reject/apply card for origin_kind = 'agent' drafts.
 * Renders all AI-provided strings as plain text (no HTML/Markdown parsing, no auto-linking).
 */
export function AgentDraftPanel({
  dealId,
  dealVersion,
  refreshToken = 0,
  onDirtyChange,
  onApplyingChange,
  parentUnsaved,
  checkParentUnsaved,
  onApplied,
  onChanged,
  externalBusy,
  onOpenDocument,
  onJumpTimeline,
}: Props) {
  const headingId = useId();
  const [avail, setAvail] = useState<boolean | null>(null);
  const [data, setData] = useState<AgentDraftListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{ id: string; key: string; fromRevision?: boolean } | null>(null);
  const [rejectConfirmId, setRejectConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const alive = useRef(true);
  const loadGenRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const rejectBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const applyBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const rejectCancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusRef = useRef<{ kind: 'reject' | 'apply'; id: string } | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      loadGenRef.current += 1;
      loadAbortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (externalSignal?: AbortSignal): Promise<AgentDraftListResponse | null> => {
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    const gen = ++loadGenRef.current;
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) ac.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const isCurrent = () => alive.current && !ac.signal.aborted && gen === loadGenRef.current;
    setLoading(true);
    try {
      if (!isCurrent()) return null;
      const a = await api<{ available: boolean }>('GET', '/proposals/availability', undefined, ac.signal);
      if (!isCurrent()) return null;
      if (a.available !== true) {
        setEditingId(null);
        setConfirmState(null);
        setRejectConfirmId(null);
        setData(null);
        setError('');
        setAvail(false);
        return null;
      }
      setAvail(true);
      const res = await api<AgentDraftListResponse>('GET', `/deals/${dealId}/agent-drafts`, undefined, ac.signal);
      if (!isCurrent()) return null;
      setData(res);
      setError('');
      // R2-01: if a refresh invalidated the draft currently being edited/confirmed, clear its lock so nothing gets stuck.
      const stillOperable = (targetId: string, needRevise: boolean) => {
        const found = res.drafts.find((x) => x.id === targetId);
        if (!found) return false;
        if (effectiveStatus(found) !== 'open' || !found.evidenceVisible || found.fieldRestricted || found.premiseChanged) return false;
        return needRevise ? res.canRevise : res.canApply;
      };
      setEditingId((cur) => {
        if (cur && !stillOperable(cur, true)) {
          setNotice('商談が更新されたため、下書きの編集を解除しました。最新の状態を確認してください。');
          return null;
        }
        return cur;
      });
      setConfirmState((cur) => {
        if (cur && !stillOperable(cur.id, false)) {
          setNotice('商談が更新されたため、確定確認を解除しました。最新の状態を確認してください。');
          return null;
        }
        return cur;
      });
      setRejectConfirmId((cur) => {
        if (cur && !stillOperable(cur, false)) {
          return null;
        }
        return cur;
      });
      return res;
    } catch (e) {
      if (!isCurrent()) return null;
      // Non-owners (managers/shared users/admins/previous owners) receive 404; clear locks and hide quietly.
      if (e instanceof ApiError && e.status === 404) {
        setEditingId(null);
        setConfirmState(null);
        setRejectConfirmId(null);
        setData(null);
        setError('');
        setAvail(false);
        return null;
      }
      setError(errorText(e, 'AI担当者の下書きを読み込めませんでした。'));
      return null;
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (loadAbortRef.current === ac) loadAbortRef.current = null;
      if (alive.current && gen === loadGenRef.current) setLoading(false);
    }
  }, [dealId]);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load, dealVersion, refreshToken]);

  useEffect(() => {
    onDirtyChange?.(editingId !== null || confirmState !== null || rejectConfirmId !== null);
  }, [editingId, confirmState, rejectConfirmId, onDirtyChange]);

  useEffect(() => {
    onApplyingChange?.(busyId !== null);
  }, [busyId, onApplyingChange]);

  useEffect(() => {
    if (rejectConfirmId !== null) {
      rejectCancelRef.current?.focus();
    } else if (confirmState !== null) {
      confirmCancelRef.current?.focus();
    } else if (pendingFocusRef.current) {
      const target = pendingFocusRef.current;
      pendingFocusRef.current = null;
      const btn = target.kind === 'reject'
        ? rejectBtnRefs.current.get(target.id)
        : applyBtnRefs.current.get(target.id);
      btn?.focus();
    }
  }, [rejectConfirmId, confirmState]);

  if (!data && error) {
    return (
      <section aria-labelledby={headingId} className="mt-4 rounded-fu-md border border-fu-negative/30 bg-fu-surface p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-medium text-fu-ink">
            <Bot className="size-4 text-fu-accent-text" aria-hidden="true" />
            AI担当者の下書き
          </h3>
        </div>
        <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>
        <div className="mt-2">
          <Button type="button" size="sm" disabled={loading} onClick={() => void load()}>
            {loading ? '読み込み中…' : '再試行'}
          </Button>
        </div>
      </section>
    );
  }

  if (avail !== true || !data || data.drafts.length === 0) return null;

  const isParentDirty = () => Boolean(checkParentUnsaved ? checkParentUnsaved() : parentUnsaved);
  const hasActionLock = busyId !== null || confirmState !== null || rejectConfirmId !== null || editingId !== null || externalBusy === true;

  const cancelRejectConfirm = (draftId: string) => {
    pendingFocusRef.current = { kind: 'reject', id: draftId };
    setRejectConfirmId(null);
  };

  const cancelApplyConfirm = (draftId: string, fromRevision?: boolean) => {
    pendingFocusRef.current = { kind: 'apply', id: draftId };
    setConfirmState(null);
    if (fromRevision) {
      setNotice('修正は保存済みです。商談にはまだ反映されていません。');
    }
  };

  const rejectOrClose = async (d: AgentDraftDto, fromConfirm = false) => {
    if (busyId || confirmState || editingId || externalBusy) return;
    if (!fromConfirm && rejectConfirmId !== null) return;
    setBusyId(d.id);
    setRowErrors((prev) => ({ ...prev, [d.id]: '' }));
    setNotice('');
    try {
      const res = await api<{ proposal: AgentDraftDto; outcome?: 'rejected' | 'conflict' }>('POST', `/proposals/${d.id}/reject`, {});
      if (!alive.current) return;
      if (res.outcome === 'conflict' || res.proposal.status === 'conflict') {
        setNotice('前提が変わった（または根拠・項目が表示できない）ため、却下には数えず「前提変更（クローズ）」として閉じました。');
      } else {
        setNotice('AI担当者の下書きを却下しました（同じ種類の下書きは14日たつか新しい顧客接触があるまで届きません）。');
      }
      setEditingId(null);
      setRejectConfirmId(null);
      onChanged?.();
      await load();
    } catch (e) {
      if (!alive.current) return;
      setRejectConfirmId(null);
      setRowErrors((prev) => ({ ...prev, [d.id]: errorText(e, '下書きを閉じられませんでした。') }));
      await load();
    } finally {
      if (alive.current) setBusyId(null);
    }
  };

  const applyDraft = async (d: AgentDraftDto, key: string) => {
    if (busyId || externalBusy) return;
    if (isParentDirty()) {
      setRowErrors((prev) => ({ ...prev, [d.id]: '商談フォームに未保存の変更があります。先に保存または破棄してから確定してください。' }));
      return;
    }
    setBusyId(d.id);
    setRowErrors((prev) => ({ ...prev, [d.id]: '' }));
    setNotice('');
    try {
      await api('POST', `/proposals/${d.id}/apply`, { idempotencyKey: key });
      if (!alive.current) return;
      setConfirmState(null);
      setEditingId(null);
      setNotice('AI担当者の下書きを確定しました。商談の内容と履歴を更新しました。');
      await onApplied?.();
      await load();
    } catch (e) {
      if (!alive.current) return;
      const code = e instanceof ApiError ? e.code : undefined;
      setRowErrors((prev) => ({ ...prev, [d.id]: errorText(e, '下書きを確定できませんでした。') }));
      if (code === 'PROPOSAL_ALREADY_APPLIED' || code === 'conflict') {
        await onApplied?.();
        if (!alive.current) return;
      }
      // Preserve confirmState and its idempotencyKey on ambiguous/network errors or APPLY_RETRY_REQUIRED (503).
      const shouldClear = code !== undefined && NON_RETRYABLE_AGENT_CODES.has(code);
      if (shouldClear) {
        setConfirmState(null);
        await load();
      }
    } finally {
      if (alive.current) setBusyId(null);
    }
  };

  const visibleDrafts = data.drafts.filter((d) => d.status !== 'superseded');
  if (visibleDrafts.length === 0) return null;

  return (
    <section
      aria-labelledby={headingId}
      className="mt-4 rounded-fu-md border border-fu-accent/30 bg-fu-accent-soft/20 p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-medium text-fu-ink">
          <Bot className="size-4 text-fu-accent-text" aria-hidden="true" />
          AI担当者の下書き
        </h3>
        <span className="text-xs text-fu-muted">現在の取引先：{data.accountName}</span>
      </div>
      {data.blockReason && (
        <p role="status" className="mb-2 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
          {BLOCK_REASON_LABEL[data.blockReason] ?? '現在は確定・修正できません（閉じる操作は可能です）。'}
        </p>
      )}
      {error && <p role="alert" className="mb-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
      {notice && <p role="status" className="mb-2 rounded-fu-md bg-fu-positive-soft px-3 py-2 text-xs text-fu-positive-text">{notice}</p>}

      <ul className="space-y-3">
        {visibleDrafts.map((d) => {
          const st = effectiveStatus(d);
          const meta = STATUS_META[st];
          const isOpen = st === 'open';
          const canOperate = isOpen && d.evidenceVisible && !d.fieldRestricted && !d.premiseChanged;
          const canClose = isOpen;
          const citedRefs = d.evidenceRefs.filter((r) => r.cited);
          const otherRefs = d.evidenceRefs.filter((r) => !r.cited);
          const isCloseOnly = !d.evidenceVisible || d.fieldRestricted || d.premiseChanged;
          const isEditing = editingId === d.id;
          const isConfirming = confirmState?.id === d.id;
          const isRejectConfirming = rejectConfirmId === d.id;
          const rowError = rowErrors[d.id];
          const blockedByUnsaved = Boolean(parentUnsaved);

          return (
            <li key={d.id} className="rounded-fu-md border border-fu-line bg-fu-surface p-3 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="blue">AI担当者が作成（{d.aiWorkerName}）</Badge>
                <Badge tone={d.effectKind === 'deal.update' ? 'blue' : 'green'}>
                  {d.effectKind === 'deal.update' ? '商談更新' : 'タスク作成'}
                </Badge>
                <Badge tone={meta.tone}>{meta.label}</Badge>
                {d.humanEditedFields.length > 0 && <Badge tone="yellow">担当者による修正あり</Badge>}
                <span className="ml-auto text-[11px] text-fu-muted">期限 {when(d.expiresAt)}</span>
              </div>

              {d.evidenceReadAt && (
                <p className="mt-1.5 text-[11px] text-fu-muted">AIが経緯を読んだ時刻：{when(d.evidenceReadAt)}</p>
              )}

              {!d.evidenceVisible && (
                <p role="alert" className="mt-2 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-2.5 py-2 text-xs text-fu-warning-text">
                  根拠を表示できないため、この下書きの値と根拠は非表示です。修正や確定はできません。
                  {canClose && '「閉じる」ボタンでクローズできます（14日制限の対象外です）。'}
                </p>
              )}

              {d.evidenceVisible && d.fieldRestricted && (
                <p role="alert" className="mt-2 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-2.5 py-2 text-xs text-fu-warning-text">
                  この項目はテナント設定で閲覧が制限されているため、値と根拠を表示できません。修正や確定はできません。
                  {canClose && '「閉じる」ボタンでクローズできます（14日制限の対象外です）。'}
                </p>
              )}

              {d.evidenceVisible && !d.fieldRestricted && d.premiseChanged && isOpen && (
                <p role="alert" className="mt-2 rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft px-2.5 py-2 text-xs text-fu-warning-text">
                  前提が変わりました。次の下書きをお待ちください。この下書きは修正・確定できません。「閉じる」ボタンでクローズできます（14日制限の対象外です）。
                </p>
              )}

              {d.evidenceVisible && !d.fieldRestricted && d.proposedValues && (
                <div className="mt-2 space-y-1.5">
                  {d.fieldNames.map((f) => {
                    const beforeVal = d.baseValues?.[f];
                    const afterVal = d.proposedValues?.[f];
                    return (
                      <div key={f} className="rounded-fu-md border border-fu-line bg-fu-sunken/50 px-2.5 py-2">
                        <p className="font-medium text-fu-body">{FIELD_LABEL[f] ?? f}</p>
                        {d.effectKind === 'deal.update' ? (
                          <p className="mt-0.5 whitespace-pre-wrap break-words text-fu-ink">
                            <span className="text-fu-muted">作成時：</span>{displayValue(f, beforeVal)}
                            <span className="mx-1.5 text-fu-muted">→</span>
                            <span className="text-fu-muted">下書き：</span>{displayValue(f, afterVal)}
                          </p>
                        ) : (
                          <p className="mt-0.5 whitespace-pre-wrap break-words text-fu-ink">{displayValue(f, afterVal)}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {d.evidenceVisible && d.evidenceRefs.length > 0 && (
                <div className="mt-2 space-y-1.5 border-t border-fu-line pt-2">
                  {citedRefs.length > 0 && (
                    <div>
                      <p className="text-[11px] font-medium text-fu-muted">挙げた記録</p>
                      <ul className="mt-1 flex flex-wrap gap-1.5">
                        {citedRefs.map((r) => (
                          <li key={r.ref}>
                            <EvidenceLinkButton item={r} onOpenDocument={onOpenDocument} onJumpTimeline={onJumpTimeline} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {otherRefs.length > 0 && (
                    <div>
                      <p className="text-[11px] font-medium text-fu-muted">そのほかに読んだ記録</p>
                      <ul className="mt-1 flex flex-wrap gap-1.5">
                        {otherRefs.map((r) => (
                          <li key={r.ref}>
                            <EvidenceLinkButton item={r} onOpenDocument={onOpenDocument} onJumpTimeline={onJumpTimeline} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {isEditing && canOperate && (
                <AgentDraftRevisionForm
                  draft={d}
                  busy={busyId === d.id}
                  onCancel={() => setEditingId(null)}
                  onSubmitRevision={async (proposedValues) => {
                    if (busyId || externalBusy) return;
                    setBusyId(d.id);
                    setRowErrors((prev) => ({ ...prev, [d.id]: '' }));
                    try {
                      const res = await api<{ proposal: AgentDraftDto; supersededProposalId: string }>('POST', `/proposals/${d.id}/revision`, { proposedValues });
                      if (!alive.current) return;
                      setEditingId(null);
                      onChanged?.();
                      const refreshed = await load();
                      if (!alive.current) return;
                      const revisedId = res?.proposal?.id;
                      const revisedRow = revisedId && refreshed ? refreshed.drafts.find((x) => x.id === revisedId) : undefined;
                      if (
                        revisedRow &&
                        refreshed?.canApply &&
                        effectiveStatus(revisedRow) === 'open' &&
                        revisedRow.evidenceVisible &&
                        !revisedRow.fieldRestricted &&
                        !revisedRow.premiseChanged
                      ) {
                        setNotice('修正を保存しました。確定前に内容を確認してください。');
                        setConfirmState({ id: revisedRow.id, key: crypto.randomUUID(), fromRevision: true });
                      } else if (refreshed && !revisedRow?.premiseChanged) {
                        setNotice('AI担当者の下書きを修正しました。内容を確認してから確定してください。');
                      }
                    } catch (err) {
                      if (!alive.current) return;
                      setRowErrors((prev) => ({ ...prev, [d.id]: errorText(err, '修正を保存できませんでした。') }));
                    } finally {
                      if (alive.current) setBusyId(null);
                    }
                  }}
                  onError={(msg) => setRowErrors((prev) => ({ ...prev, [d.id]: msg }))}
                />
              )}

              {isRejectConfirming && canOperate && (
                <div
                  role="region"
                  aria-label="却下の確認"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      if (busyId !== d.id) cancelRejectConfirm(d.id);
                    }
                  }}
                  className="mt-3 rounded-fu-md border border-fu-warning/40 bg-fu-warning-soft/50 p-3"
                >
                  <p className="font-medium text-fu-ink">この下書きを却下しますか？</p>
                  <p className="mt-1 text-xs leading-5 text-fu-body">
                    却下すると、同じ種類の下書きは14日たつか新しい顧客接触があるまで届きません。
                  </p>
                  <div className="mt-2 flex flex-wrap justify-end gap-2">
                    <Button
                      ref={(el) => { if (rejectConfirmId === d.id) rejectCancelRef.current = el; }}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyId === d.id}
                      onClick={() => cancelRejectConfirm(d.id)}
                    >
                      キャンセル
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={busyId === d.id}
                      onClick={() => void rejectOrClose(d, true)}
                    >
                      {busyId === d.id ? '却下中…' : '却下を確定する'}
                    </Button>
                  </div>
                </div>
              )}

              {isConfirming && canOperate && (
                <div
                  role="region"
                  aria-label="確定前の最終確認"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      if (busyId !== d.id) cancelApplyConfirm(d.id, confirmState.fromRevision);
                    }
                  }}
                  className="mt-3 rounded-fu-md border border-fu-accent/40 bg-fu-accent-soft/30 p-3"
                >
                  <p className="font-medium text-fu-ink">確定する前に、現在の値・作成時の値・下書きの値を比較してください。</p>
                  <div className="mt-2 space-y-1.5">
                    {d.fieldNames.map((f) => (
                      <div key={f} className="rounded-fu-md border border-fu-line bg-fu-surface px-2.5 py-2">
                        <p className="font-medium">{FIELD_LABEL[f] ?? f}</p>
                        {d.effectKind === 'deal.update' && (
                          <>
                            <p className="whitespace-pre-wrap break-words text-fu-muted">いまの値：{displayValue(f, data.currentValues[f as 'next_step' | 'next_step_due_date'])}</p>
                            <p className="whitespace-pre-wrap break-words text-fu-muted">作成時の値：{displayValue(f, d.baseValues?.[f])}</p>
                          </>
                        )}
                        <p className="whitespace-pre-wrap break-words font-medium text-fu-ink">下書きの値：{displayValue(f, d.proposedValues?.[f])}</p>
                      </div>
                    ))}
                  </div>
                  <div className="mt-2 flex flex-wrap justify-end gap-2">
                    <Button
                      ref={(el) => { if (confirmState?.id === d.id) confirmCancelRef.current = el; }}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyId === d.id}
                      onClick={() => cancelApplyConfirm(d.id, confirmState.fromRevision)}
                    >
                      キャンセル
                    </Button>
                    <Button type="button" size="sm" variant="primary" disabled={busyId === d.id || blockedByUnsaved} onClick={() => void applyDraft(d, confirmState.key)}>
                      {busyId === d.id ? '確定中…' : 'この内容で確定する'}
                    </Button>
                  </div>
                </div>
              )}

              {rowError && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-2.5 py-1.5 text-xs text-fu-negative-text">{rowError}</p>}

              {isOpen && !isEditing && !isConfirming && !isRejectConfirming && (
                <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
                  {blockedByUnsaved && canOperate && (
                    <span className="mr-auto text-[11px] text-fu-warning-text">商談フォームの未保存変更を先に保存または破棄してください。</span>
                  )}
                  <Button
                    ref={(el) => {
                      if (el) rejectBtnRefs.current.set(d.id, el);
                      else rejectBtnRefs.current.delete(d.id);
                    }}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={hasActionLock}
                    onClick={() => {
                      if (isCloseOnly) {
                        void rejectOrClose(d);
                      } else {
                        setRowErrors((prev) => ({ ...prev, [d.id]: '' }));
                        setRejectConfirmId(d.id);
                      }
                    }}
                  >
                    {isCloseOnly ? '閉じる' : '却下する'}
                  </Button>
                  {canOperate && data.canRevise && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={hasActionLock}
                      onClick={() => { setEditingId(d.id); setRowErrors((prev) => ({ ...prev, [d.id]: '' })); }}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />修正する
                    </Button>
                  )}
                  {canOperate && data.canApply && (
                    <Button
                      ref={(el) => {
                        if (el) applyBtnRefs.current.set(d.id, el);
                        else applyBtnRefs.current.delete(d.id);
                      }}
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={hasActionLock || blockedByUnsaved}
                      onClick={() => setConfirmState({ id: d.id, key: crypto.randomUUID(), fromRevision: false })}
                    >
                      確定する
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function EvidenceLinkButton({
  item,
  onOpenDocument,
  onJumpTimeline,
}: {
  item: AgentEvidenceRefDto;
  onOpenDocument?: (docId: string) => void;
  onJumpTimeline?: (eventId: string) => void;
}) {
  if (item.kind === 'note_document') {
    return (
      <button
        type="button"
        onClick={() => onOpenDocument?.(item.id)}
        className="inline-flex items-center gap-1 rounded-full border border-fu-line-strong bg-fu-surface px-2.5 py-1 text-[11px] text-fu-ink hover:bg-fu-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-fu-accent"
      >
        <FileText className="size-3 shrink-0 text-fu-muted" aria-hidden="true" />
        <span>議事録：{item.title || item.id.slice(0, 8)}</span>
        {item.version !== undefined && <span className="text-fu-muted">v{item.version}</span>}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onJumpTimeline?.(item.id)}
      className="inline-flex items-center gap-1 rounded-full border border-fu-line-strong bg-fu-surface px-2.5 py-1 text-[11px] text-fu-ink hover:bg-fu-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-fu-accent"
    >
      <History className="size-3 shrink-0 text-fu-muted" aria-hidden="true" />
      <span>{ACT_KIND_LABEL[item.eventKind ?? ''] ?? '活動'}</span>
      {item.createdAt && <span className="text-fu-muted">{when(item.createdAt)}</span>}
    </button>
  );
}

function AgentDraftRevisionForm({
  draft,
  busy,
  onCancel,
  onSubmitRevision,
  onError,
}: {
  draft: AgentDraftDto;
  busy: boolean;
  onCancel: () => void;
  onSubmitRevision: (proposedValues: Record<string, unknown>) => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of draft.fieldNames) {
      const v = draft.proposedValues?.[f];
      init[f] = v === null || v === undefined ? '' : String(v);
    }
    return init;
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const proposedValues: Record<string, unknown> = {};
    for (const f of draft.fieldNames) {
      const raw = values[f] ?? '';
      if ((f === 'next_step_due_date' || f === 'due_date') && raw.trim() === '') {
        onError('期限は空にできません。日付を指定してください。');
        return;
      }
      proposedValues[f] = raw;
    }
    await onSubmitRevision(proposedValues);
  };

  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="mt-3 space-y-2.5 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-3">
      <p className="text-xs font-medium">AI担当者の下書きを修正</p>
      <fieldset disabled={busy} className="contents">
      {draft.fieldNames.map((f) => (
        <Field key={f} label={FIELD_LABEL[f] ?? f}>
          {(p) => {
            if (f === 'next_step') {
              return (
                <NobitaTextInput
                  {...p}
                  ariaLabel={FIELD_LABEL[f]}
                  value={values[f] ?? ''}
                  onChange={(next) => setValues((cur) => ({ ...cur, [f]: next }))}
                  disabled={busy}
                  maxLength={500}
                  minHeight="60px"
                />
              );
            }
            if (f === 'next_step_due_date' || f === 'due_date') {
              return (
                <input
                  {...p}
                  type="date"
                  required
                  value={values[f] ?? ''}
                  onChange={(e) => setValues((cur) => ({ ...cur, [f]: e.target.value }))}
                  className={inputClass}
                />
              );
            }
            if (f === 'kind') {
              return (
                <select
                  {...p}
                  value={values[f] ?? 'todo'}
                  onChange={(e) => setValues((cur) => ({ ...cur, [f]: e.target.value }))}
                  className={inputClass}
                >
                  <option value="todo">ToDo</option>
                  <option value="call">電話</option>
                  <option value="meeting">会議</option>
                  <option value="email">メール</option>
                </select>
              );
            }
            if (f === 'priority') {
              return (
                <select
                  {...p}
                  value={values[f] ?? 'normal'}
                  onChange={(e) => setValues((cur) => ({ ...cur, [f]: e.target.value }))}
                  className={inputClass}
                >
                  <option value="low">低</option>
                  <option value="normal">通常</option>
                  <option value="high">高</option>
                </select>
              );
            }
            return (
              <input
                {...p}
                value={values[f] ?? ''}
                maxLength={f === 'title' ? 150 : 200}
                onChange={(e) => setValues((cur) => ({ ...cur, [f]: e.target.value }))}
                className={inputClass}
              />
            );
          }}
        </Field>
      ))}
      </fieldset>
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>キャンセル</Button>
        <Button type="submit" size="sm" variant="primary" disabled={busy}>{busy ? '保存中…' : '修正を保存'}</Button>
      </div>
    </form>
  );
}
