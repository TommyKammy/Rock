import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Building2, Network, UsersRound } from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import { stageLabel as defaultStageLabel } from '@/lib/format';
import {
  type ContactRoleKey,
  NODE_HEIGHT,
  NODE_WIDTH,
  ROLE_BADGE_TONE,
  ROLE_KEYS,
  ROLE_LABELS,
  type RelationMapContact,
  type RelationMapResponse,
  type RelationMapRole,
  buildRelationMapLayout,
  visibleDescendantIds,
} from '@/lib/relationMapLayout';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, inputClass, selectClass } from '@/ui/kit';

const KEEP_ARCHIVED_MANAGER = '__keep_archived__';

type ManagerDraft = {
  contactId: string;
  baseVersion: number;
  initialReportsToContactId: string;
  reportsToContactId: string;
  staleConflict: boolean;
};

type RoleDraft = {
  mode: 'create' | 'edit';
  dealId: string;
  contactId: string;
  baseToken: string;
  initialRole: ContactRoleKey;
  initialIsPrimary: boolean;
  initialNote: string;
  role: ContactRoleKey;
  isPrimary: boolean;
  note: string;
  staleConflict: boolean;
};

type LoadedPayload = {
  dealId: string;
  res: RelationMapResponse;
};

type NoticeState = {
  kind: 'manager_updated' | 'role_created' | 'role_updated' | 'role_removed';
  contactId: string;
};

type PendingAction =
  | { kind: 'switch_deal'; nextDealId: string }
  | { kind: 'open_manager'; contactId: string; triggerEl: HTMLElement | null }
  | { kind: 'open_role'; contactId: string; triggerEl: HTMLElement | null }
  | { kind: 'select_contact'; contactId: string }
  | { kind: 'close_manager' }
  | { kind: 'close_role' }
  | { kind: 'remove_role'; dealId: string; roleId: string; contactId: string; contactName: string; baseToken: string };

type InvalidationReason = 'access_lost' | 'data_changed';

type ContactFieldKey = 'email' | 'title' | 'department' | 'phone' | 'mobile';
const CONTACT_FIELD_KEYS: readonly ContactFieldKey[] = ['email', 'title', 'department', 'phone', 'mobile'];
export type KnownContactFields = Partial<Record<ContactFieldKey, string | undefined>>;

function normalizeContactField(key: ContactFieldKey, value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return key === 'email' ? trimmed.toLowerCase() : trimmed;
}

type RelationMapPanelProps = {
  mode: 'account' | 'deal';
  accountId?: string;
  dealId?: string;
  refreshKey?: number;
  invalidationRev?: number;
  knownContactIds?: string[];
  knownContactFields?: Record<string, KnownContactFields>;
  knownRoleContactIds?: string[];
  knownDealIds?: string[];
  stageLabelOf?: (stage: string, dealId?: string) => string;
  onSelectedDealChange?: (dealId: string) => void;
  allocateTick?: () => number;
  onDataChanged?: () => void;
  onVisibilityInvalidated?: (reason: InvalidationReason) => void;
  onLoadSuccess?: (roleContactIds: string[], tick: number, roleSig: string) => void;
  onLoadError?: (accessLost: boolean) => void;
  rolesSyncState?: 'ok' | 'reconciling' | 'blocked';
  onRetryRolesSync?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
};

function buildBaseDescriptor(parts: { name: string; title?: string; department?: string; accountName?: string }): string {
  const details = [parts.accountName, parts.title, parts.department].filter(Boolean).join('・');
  return details ? `${parts.name}（${details}）` : parts.name;
}

/** Assigns collision-free display labels and visual suffixes so homonyms are distinguishable even before clicking. */
function assignUniqueLabels(entries: Array<{ id: string; base: string }>): { labels: Map<string, string>; suffixes: Map<string, string> } {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.base, (counts.get(e.base) ?? 0) + 1);
  const usedLabels = new Set<string>();
  const labels = new Map<string, string>();
  const suffixes = new Map<string, string>();
  for (const e of entries) {
    if ((counts.get(e.base) ?? 0) === 1) {
      usedLabels.add(e.base);
      labels.set(e.id, e.base);
    }
  }
  const nextOrdinal = new Map<string, number>();
  for (const e of entries) {
    if (labels.has(e.id)) continue;
    let n = nextOrdinal.get(e.base) ?? 1;
    let suffix = `（${n}番目）`;
    let candidate = `${e.base}${suffix}`;
    while (usedLabels.has(candidate)) {
      n += 1;
      suffix = `（${n}番目）`;
      candidate = `${e.base}${suffix}`;
    }
    nextOrdinal.set(e.base, n + 1);
    usedLabels.add(candidate);
    labels.set(e.id, candidate);
    suffixes.set(e.id, suffix);
  }
  return { labels, suffixes };
}

function pendingActionMessage(action: PendingAction): string {
  if (action.kind === 'switch_deal') return '役割の入力内容を破棄して商談を切り替えますか？';
  if (action.kind === 'remove_role') return '編集中の入力内容を破棄してこの役割を外しますか？';
  if (action.kind === 'close_manager') return '上司の未保存の入力内容を破棄して閉じますか？';
  if (action.kind === 'close_role') return '役割の未保存の入力内容を破棄して閉じますか？';
  return '保存していない入力内容を破棄して別の担当者に切り替えますか？';
}

function pendingActionConfirmLabel(action: PendingAction): string {
  if (action.kind === 'switch_deal') return '破棄して切り替え';
  if (action.kind === 'remove_role') return '破棄して外す';
  if (action.kind === 'close_manager' || action.kind === 'close_role') return '破棄して閉じる';
  return '破棄して切り替え';
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/**
 * Contact reporting-line and buying-committee relation map rendered with zero external libraries or external network calls.
 * Pairs an inline SVG/HTML diagram with a full semantic data table so every piece of information and action works by keyboard and screen reader.
 */
export function RelationMapPanel({
  mode,
  accountId,
  dealId,
  refreshKey = 0,
  invalidationRev = 0,
  knownContactIds,
  knownContactFields,
  knownRoleContactIds,
  knownDealIds,
  stageLabelOf,
  onSelectedDealChange,
  allocateTick,
  onDataChanged,
  onVisibilityInvalidated,
  onLoadSuccess,
  onLoadError,
  rolesSyncState = 'ok',
  onRetryRolesSync,
  onDirtyChange,
  onBusyChange,
}: RelationMapPanelProps) {
  const scopeKey = mode === 'account' ? `account:${accountId ?? ''}` : `deal:${dealId ?? ''}`;
  return (
    <RelationMapPanelInner
      key={scopeKey}
      mode={mode}
      accountId={accountId}
      dealId={dealId}
      refreshKey={refreshKey}
      invalidationRev={invalidationRev}
      knownContactIds={knownContactIds}
      knownContactFields={knownContactFields}
      knownRoleContactIds={knownRoleContactIds}
      knownDealIds={knownDealIds}
      stageLabelOf={stageLabelOf}
      onSelectedDealChange={onSelectedDealChange}
      allocateTick={allocateTick}
      onDataChanged={onDataChanged}
      onVisibilityInvalidated={onVisibilityInvalidated}
      onLoadSuccess={onLoadSuccess}
      onLoadError={onLoadError}
      rolesSyncState={rolesSyncState}
      onRetryRolesSync={onRetryRolesSync}
      onDirtyChange={onDirtyChange}
      onBusyChange={onBusyChange}
    />
  );
}

function RelationMapPanelInner({
  mode,
  accountId,
  dealId,
  refreshKey = 0,
  invalidationRev = 0,
  knownContactIds,
  knownContactFields,
  knownRoleContactIds,
  knownDealIds,
  stageLabelOf = defaultStageLabel,
  onSelectedDealChange,
  allocateTick,
  onDataChanged,
  onVisibilityInvalidated,
  onLoadSuccess,
  onLoadError,
  rolesSyncState = 'ok',
  onRetryRolesSync,
  onDirtyChange,
  onBusyChange,
}: RelationMapPanelProps) {
  const rolesSyncBlocked = rolesSyncState !== 'ok';
  const [loaded, setLoaded] = useState<LoadedPayload | null>(null);
  const [selectedDealId, setSelectedDealId] = useState<string>(mode === 'deal' ? (dealId ?? '') : '');
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [loadErrorRetryable, setLoadErrorRetryable] = useState(false);
  const [dataInvalidated, setDataInvalidated] = useState(false);
  const [rolesInvalidated, setRolesInvalidated] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [busy, setBusy] = useState(false);
  const [focusRestoreTick, setFocusRestoreTick] = useState(0);

  // Active editor states (kept across routine reloads; baseVersion/baseToken pinned at edit start).
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [managerDraft, setManagerDraft] = useState<ManagerDraft | null>(null);
  const [roleDraft, setRoleDraft] = useState<RoleDraft | null>(null);

  const expectedDealId = mode === 'deal' ? (dealId ?? '') : selectedDealId;

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const expectedDealIdRef = useRef(expectedDealId);
  expectedDealIdRef.current = expectedDealId;
  const managerDraftRef = useRef(managerDraft);
  managerDraftRef.current = managerDraft;
  const roleDraftRef = useRef(roleDraft);
  roleDraftRef.current = roleDraft;
  const pendingActionRef = useRef(pendingAction);
  pendingActionRef.current = pendingAction;
  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  const prevContactsRef = useRef<Map<string, boolean> | null>(null);
  const prevContactFieldsRef = useRef<Map<string, Record<ContactFieldKey, string | undefined>> | null>(null);
  const prevExternalRef = useRef<Map<string, boolean> | null>(null);
  const prevDealsRef = useRef<Set<string> | null>(null);
  const notifiedAnonSigRef = useRef<string>('');
  const notifiedFieldChangeSigRef = useRef<string>('');
  const notifiedMissingDealsSigRef = useRef<string>('');
  const prevInvalidationRevRef = useRef(invalidationRev);
  const knownContactIdsRef = useRef(knownContactIds);
  knownContactIdsRef.current = knownContactIds;
  const knownContactFieldsRef = useRef(knownContactFields);
  knownContactFieldsRef.current = knownContactFields;
  const knownRoleContactIdsRef = useRef(knownRoleContactIds);
  knownRoleContactIdsRef.current = knownRoleContactIds;
  const knownDealIdsRef = useRef(knownDealIds);
  knownDealIdsRef.current = knownDealIds;
  const onSelectedDealChangeRef = useRef(onSelectedDealChange);
  onSelectedDealChangeRef.current = onSelectedDealChange;
  const allocateTickRef = useRef(allocateTick);
  allocateTickRef.current = allocateTick;
  const pendingManagerConflictRef = useRef<{ contactId: string } | null>(null);
  const pendingRoleConflictRef = useRef<{ dealId: string; contactId: string; kind: 'stale' | 'exists' } | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestoreRef = useRef(false);
  const preserveActionErrorOnceRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onVisibilityInvalidatedRef = useRef(onVisibilityInvalidated);
  onVisibilityInvalidatedRef.current = onVisibilityInvalidated;
  const onLoadSuccessRef = useRef(onLoadSuccess);
  onLoadSuccessRef.current = onLoadSuccess;
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  const dealSelectId = useId();
  const svgTitleId = useId();
  const tableCaptionId = useId();
  const mgrSelectId = useId();
  const roleSelectId = useId();
  const roleNoteId = useId();
  const externalHeadingId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      onDirtyChangeRef.current?.(false);
      onBusyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (rolesSyncBlocked) setPendingAction(null);
  }, [rolesSyncBlocked]);

  const data = loaded?.res ?? null;
  const effectiveRolesInvalidated = rolesInvalidated || rolesSyncBlocked;
  const visibleData = !loadError && !dataInvalidated && !rolesSyncBlocked && data ? data : null;
  const dealSynced = loaded !== null && loaded.dealId === expectedDealId;
  const selectedDeal = dealSynced && !effectiveRolesInvalidated ? (data?.selectedDeal ?? null) : null;
  const activeToken = dealSynced
    && !effectiveRolesInvalidated
    && selectedDeal?.canEditRoles
    && typeof selectedDeal.contactRolesToken === 'string'
    && selectedDeal.contactRolesToken.length > 0
    ? selectedDeal.contactRolesToken
    : null;
  const managerOpsEnabled = Boolean(visibleData && !loading && !busy && visibleData.canReadReportsTo && visibleData.canEditReportsTo);
  const roleOpsEnabled = Boolean(visibleData && !loading && !busy && !effectiveRolesInvalidated && dealSynced && selectedDeal && activeToken);

  const inAccountRoles = useMemo(
    () => (dealSynced && !effectiveRolesInvalidated ? (data?.inAccountRoles ?? []) : []),
    [dealSynced, effectiveRolesInvalidated, data?.inAccountRoles],
  );
  const externalRoles = useMemo(
    () => (dealSynced && !effectiveRolesInvalidated ? (data?.externalRoles ?? []) : []),
    [dealSynced, effectiveRolesInvalidated, data?.externalRoles],
  );

  const roleByContactId = useMemo(() => {
    const map = new Map<string, RelationMapRole>();
    for (const r of inAccountRoles) map.set(r.contactId, r);
    return map;
  }, [inAccountRoles]);

  const allRoleByContactId = useMemo(() => {
    const map = new Map<string, RelationMapRole>();
    for (const r of inAccountRoles) map.set(r.contactId, r);
    for (const r of externalRoles) map.set(r.contactId, r);
    return map;
  }, [inAccountRoles, externalRoles]);

  const contactById = useMemo(() => {
    const map = new Map<string, RelationMapContact>();
    for (const c of data?.contacts ?? []) map.set(c.id, c);
    return map;
  }, [data?.contacts]);

  const managerDirty = Boolean(managerDraft && managerDraft.reportsToContactId !== managerDraft.initialReportsToContactId);
  const liveRoleExisting = roleDraft ? allRoleByContactId.get(roleDraft.contactId) ?? null : null;
  const roleDirty = Boolean(
    roleDraft && (
      roleDraft.role !== roleDraft.initialRole
      || roleDraft.isPrimary !== roleDraft.initialIsPrimary
      || roleDraft.note !== roleDraft.initialNote
      || (roleDraft.staleConflict && liveRoleExisting !== null && (
        roleDraft.role !== liveRoleExisting.role
        || roleDraft.isPrimary !== liveRoleExisting.isPrimary
        || roleDraft.note !== liveRoleExisting.note
      ))
    ),
  );
  const anyDirty = managerDirty || roleDirty;

  useEffect(() => {
    onDirtyChangeRef.current?.(anyDirty);
  }, [anyDirty]);

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  useEffect(() => {
    if (!loading && !busy && pendingFocusRestoreRef.current) {
      pendingFocusRestoreRef.current = false;
      const el = lastTriggerRef.current;
      if (el && el !== document.body && el.isConnected && !(el as HTMLButtonElement).disabled) {
        el.focus();
      } else {
        headingRef.current?.focus();
      }
    }
  }, [loading, busy, focusRestoreTick]);

  const scheduleFocusRestore = useCallback(() => {
    pendingFocusRestoreRef.current = true;
    setFocusRestoreTick((x) => x + 1);
  }, []);

  const focusEditor = useCallback(() => {
    setTimeout(() => {
      if (mountedRef.current) editorRef.current?.focus();
    }, 0);
  }, []);

  const reconcileDrafts = useCallback((res: RelationMapResponse, requestedDealId: string) => {
    const warnings: string[] = [];
    let visibilityChanged = false;

    const prevMap = prevContactsRef.current;
    const nextMap = new Map<string, boolean>();
    for (const c of res.contacts) nextMap.set(c.id, Boolean(c.anonymized));
    if (prevMap) {
      for (const [id, wasAnon] of prevMap.entries()) {
        if (!nextMap.has(id) || (!wasAnon && nextMap.get(id) === true)) {
          visibilityChanged = true;
          break;
        }
      }
    } else if (knownContactIdsRef.current && knownContactIdsRef.current.length > 0) {
      for (const kid of knownContactIdsRef.current) {
        if (!nextMap.has(kid)) {
          visibilityChanged = true;
          break;
        }
      }
    }
    prevContactsRef.current = nextMap;

    const nextFieldsMap = new Map<string, Record<ContactFieldKey, string | undefined>>();
    const changedFields = new Set<string>();
    for (const c of res.contacts) {
      const curFields: Record<ContactFieldKey, string | undefined> = {
        email: normalizeContactField('email', c.email),
        title: normalizeContactField('title', c.title),
        department: normalizeContactField('department', c.department),
        phone: normalizeContactField('phone', c.phone),
        mobile: normalizeContactField('mobile', c.mobile),
      };
      nextFieldsMap.set(c.id, curFields);
      const prevFields = prevContactFieldsRef.current?.get(c.id);
      const knownFields = knownContactFieldsRef.current?.[c.id];
      for (const key of CONTACT_FIELD_KEYS) {
        const curVal = curFields[key];
        let drifted = false;
        if (prevFields && prevFields[key] !== curVal) {
          drifted = true;
        }
        if (!drifted && knownFields && key in knownFields) {
          const knownVal = normalizeContactField(key, knownFields[key]);
          if (curVal === undefined) {
            if (knownVal !== undefined && knownVal !== '') drifted = true;
          } else if (knownVal === undefined) {
            if (curVal !== '') drifted = true;
          } else if (knownVal !== curVal) {
            drifted = true;
          }
        }
        if (drifted) changedFields.add(`${c.id}:${key}:${curVal ?? '__omitted__'}`);
      }
    }
    const fieldChangeSig = [...changedFields].sort().join(',');
    if (fieldChangeSig !== '' && fieldChangeSig !== notifiedFieldChangeSigRef.current) {
      visibilityChanged = true;
    }
    notifiedFieldChangeSigRef.current = fieldChangeSig;
    prevContactFieldsRef.current = nextFieldsMap;

    const prevExtMap = prevExternalRef.current;
    const nextExtMap = new Map<string, boolean>();
    for (const r of res.externalRoles) nextExtMap.set(r.contactId, Boolean(r.anonymized));
    if (prevExtMap) {
      for (const [id, wasAnon] of prevExtMap.entries()) {
        if (!nextExtMap.has(id) || (!wasAnon && nextExtMap.get(id) === true)) {
          visibilityChanged = true;
          break;
        }
      }
    } else if (knownRoleContactIdsRef.current && knownRoleContactIdsRef.current.length > 0) {
      const nextRoleIds = new Set<string>([
        ...res.inAccountRoles.map((r) => r.contactId),
        ...res.externalRoles.map((r) => r.contactId),
      ]);
      for (const rid of knownRoleContactIdsRef.current) {
        if (!nextRoleIds.has(rid)) {
          visibilityChanged = true;
          break;
        }
      }
    }
    prevExternalRef.current = nextExtMap;

    if (mode === 'account') {
      const nextDealIds = new Set<string>(res.deals.map((d) => d.id));
      const missing = new Set<string>();
      if (prevDealsRef.current) {
        for (const did of prevDealsRef.current) {
          if (!nextDealIds.has(did)) missing.add(did);
        }
      }
      if (knownDealIdsRef.current && knownDealIdsRef.current.length > 0) {
        for (const did of knownDealIdsRef.current) {
          if (!nextDealIds.has(did)) missing.add(did);
        }
      }
      const missingSig = [...missing].sort().join(',');
      if (missingSig !== '' && missingSig !== notifiedMissingDealsSigRef.current) {
        visibilityChanged = true;
      }
      notifiedMissingDealsSigRef.current = missingSig;
      prevDealsRef.current = nextDealIds;
    }

    // Also notify parent on initial fetch (or whenever the set of anonymized IDs changes).
    const anonIds = [
      ...res.contacts.filter((c) => c.anonymized).map((c) => `c:${c.id}`),
      ...res.externalRoles.filter((r) => r.anonymized).map((r) => `e:${r.contactId}`),
    ].sort();
    const anonSig = anonIds.join(',');
    if (anonSig !== '' && anonSig !== notifiedAnonSigRef.current) {
      visibilityChanged = true;
    }
    notifiedAnonSigRef.current = anonSig;

    const curNotice = noticeRef.current;
    if (curNotice?.contactId) {
      const c = res.contacts.find((x) => x.id === curNotice.contactId);
      const r = [...res.inAccountRoles, ...res.externalRoles].find((x) => x.contactId === curNotice.contactId);
      if ((!c && !r) || c?.anonymized || (!c && r?.anonymized)) {
        setNotice(null);
      }
    }

    // Invalidate pending delete or transition confirmation if target disappeared or changed.
    const curPending = pendingActionRef.current;
    if (curPending?.kind === 'remove_role') {
      const freshToken = res.selectedDeal?.canEditRoles && typeof res.selectedDeal.contactRolesToken === 'string'
        ? res.selectedDeal.contactRolesToken
        : null;
      const roleStillMatches = [...res.inAccountRoles, ...res.externalRoles].some(
        (r) => r.id === curPending.roleId && r.contactId === curPending.contactId,
      );
      if (res.selectedDeal?.id !== curPending.dealId || freshToken !== curPending.baseToken || !roleStillMatches) {
        setPendingAction(null);
        warnings.push('一覧が更新されたため、役割の削除確認を取り消しました。最新の内容を確認してからもう一度お試しください。');
      }
    } else if (curPending?.kind === 'open_manager') {
      const target = res.contacts.find((c) => c.id === curPending.contactId);
      if (!res.canReadReportsTo || !res.canEditReportsTo || !target || target.anonymized) {
        setPendingAction(null);
        warnings.push('切り替え先の担当者は現在編集できないため、元の入力を保持しました。');
      }
    } else if (curPending?.kind === 'open_role') {
      const freshDeal = res.selectedDeal;
      const freshToken = freshDeal?.canEditRoles && typeof freshDeal.contactRolesToken === 'string' && freshDeal.contactRolesToken.length > 0
        ? freshDeal.contactRolesToken
        : null;
      const targetContact = res.contacts.find((c) => c.id === curPending.contactId);
      const targetRole = [...res.inAccountRoles, ...res.externalRoles].find((r) => r.contactId === curPending.contactId);
      const targetOk = Boolean(freshToken && ((targetContact && !targetContact.anonymized) || (!targetContact && targetRole && !targetRole.anonymized)));
      if (!targetOk) {
        setPendingAction(null);
        warnings.push('切り替え先の担当者は現在編集できないため、元の入力を保持しました。');
      }
    } else if (curPending?.kind === 'select_contact') {
      if (!res.contacts.some((c) => c.id === curPending.contactId)) {
        setPendingAction(null);
      }
    } else if (curPending?.kind === 'switch_deal') {
      if (curPending.nextDealId !== '' && !res.deals.some((d) => d.id === curPending.nextDealId)) {
        setPendingAction(null);
        warnings.push('切り替え先の商談は現在表示できないため、元の入力を保持しました。');
      }
    }

    const curMgr = managerDraftRef.current;
    const mgrConflict = pendingManagerConflictRef.current;
    let nextHasMgr = Boolean(curMgr);
    if (curMgr) {
      const contact = res.contacts.find((c) => c.id === curMgr.contactId);
      if (!res.canReadReportsTo || !res.canEditReportsTo || !contact || contact.anonymized) {
        setManagerDraft(null);
        nextHasMgr = false;
        if (mgrConflict?.contactId === curMgr.contactId) pendingManagerConflictRef.current = null;
        visibilityChanged = true;
        warnings.push('編集対象の担当者が匿名化・不可視化または上司編集不可になったため、上司の入力内容を破棄して編集欄を閉じました。');
      } else {
        const blocked = visibleDescendantIds(res.contacts, curMgr.contactId);
        let nextReportsTo = curMgr.reportsToContactId;
        let nextInitial = curMgr.initialReportsToContactId;
        if (nextReportsTo === KEEP_ARCHIVED_MANAGER && contact.reportsToStatus !== 'archived') {
          nextReportsTo = contact.reportsToStatus === 'active' && contact.reportsToContactId ? contact.reportsToContactId : '';
          nextInitial = nextReportsTo;
          warnings.push('アーカイブ済みの上司の状態が更新されたため、上司の選択を更新しました。');
        } else if (nextReportsTo && nextReportsTo !== KEEP_ARCHIVED_MANAGER) {
          const becameArchived = contact.reportsToStatus === 'archived' && (
            contact.archivedManager?.id === nextReportsTo || nextReportsTo === curMgr.initialReportsToContactId
          );
          if (becameArchived) {
            nextReportsTo = KEEP_ARCHIVED_MANAGER;
            if (nextInitial === curMgr.reportsToContactId) nextInitial = KEEP_ARCHIVED_MANAGER;
            warnings.push('選択していた上司がアーカイブされたため、「現在のまま（アーカイブ済みの上司）」に切り替えました。');
          } else {
            const candidateOk = res.contacts.some(
              (cand) => cand.id === nextReportsTo && !cand.anonymized && !blocked.has(cand.id),
            );
            if (!candidateOk) {
              nextReportsTo = contact.reportsToStatus === 'archived'
                ? KEEP_ARCHIVED_MANAGER
                : contact.reportsToStatus === 'active' && contact.reportsToContactId
                  ? contact.reportsToContactId
                  : '';
              warnings.push('選択していた上司候補が選択できなくなったため、上司の選択を現在の上司に戻しました。');
            }
          }
        }
        if (mgrConflict && mgrConflict.contactId === curMgr.contactId) {
          pendingManagerConflictRef.current = null;
          setManagerDraft({
            ...curMgr,
            baseVersion: contact.version,
            initialReportsToContactId: nextInitial,
            reportsToContactId: nextReportsTo,
            staleConflict: true,
          });
        } else if (nextReportsTo !== curMgr.reportsToContactId || nextInitial !== curMgr.initialReportsToContactId) {
          setManagerDraft({
            ...curMgr,
            initialReportsToContactId: nextInitial,
            reportsToContactId: nextReportsTo,
          });
        }
      }
    } else if (mgrConflict) {
      pendingManagerConflictRef.current = null;
    }

    const curRole = roleDraftRef.current;
    const roleConflict = pendingRoleConflictRef.current;
    let nextHasRole = Boolean(curRole);
    if (curRole) {
      const freshDeal = res.selectedDeal;
      const freshToken = freshDeal?.canEditRoles && typeof freshDeal.contactRolesToken === 'string' && freshDeal.contactRolesToken.length > 0
        ? freshDeal.contactRolesToken
        : null;
      const dealMatches = Boolean(freshDeal && freshDeal.id === requestedDealId && freshDeal.id === curRole.dealId);
      const inContact = res.contacts.find((c) => c.id === curRole.contactId);
      const existingRole = [...res.inAccountRoles, ...res.externalRoles].find((r) => r.contactId === curRole.contactId);
      const visibleAndEditable = dealMatches && Boolean(freshToken) && (
        (inContact && !inContact.anonymized)
        || (!inContact && existingRole && !existingRole.anonymized)
      );

      if (!visibleAndEditable || !freshToken) {
        setRoleDraft(null);
        nextHasRole = false;
        if (roleConflict && roleConflict.dealId === curRole.dealId && roleConflict.contactId === curRole.contactId) {
          pendingRoleConflictRef.current = null;
        }
        visibilityChanged = true;
        warnings.push('編集対象の担当者が匿名化・不可視化または役割編集不可になったため、役割の入力内容を破棄して編集欄を閉じました。');
      } else if (roleConflict && roleConflict.dealId === curRole.dealId && roleConflict.contactId === curRole.contactId) {
        pendingRoleConflictRef.current = null;
        setRoleDraft({
          ...curRole,
          mode: existingRole ? 'edit' : 'create',
          baseToken: freshToken,
          staleConflict: true,
        });
      }
    } else if (roleConflict) {
      pendingRoleConflictRef.current = null;
    }

    if ((curMgr || curRole) && !nextHasMgr && !nextHasRole) {
      setSelectedContactId(null);
      scheduleFocusRestore();
    }

    if (warnings.length > 0) {
      setActionError((prev) => (prev ? `${prev} ${warnings.join(' ')}` : warnings.join(' ')));
    }
    return visibilityChanged;
  }, []);

  const load = useCallback(async (opts?: { keepActionError?: boolean }) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    const tick = allocateTickRef.current?.() ?? 0;
    const reqDealId = expectedDealIdRef.current;
    const path = mode === 'deal'
      ? `/deals/${dealId}/relation-map`
      : `/accounts/${accountId}/relation-map${reqDealId ? `?dealId=${encodeURIComponent(reqDealId)}` : ''}`;
    const preserveOnce = preserveActionErrorOnceRef.current;
    preserveActionErrorOnceRef.current = false;
    const keepErr = Boolean(
      opts?.keepActionError
      || preserveOnce
      || pendingManagerConflictRef.current !== null
      || pendingRoleConflictRef.current !== null,
    );
    if (!keepErr) setActionError('');
    setLoadError('');
    setLoadErrorRetryable(false);
    setLoading(true);
    try {
      const res = await api<RelationMapResponse>('GET', path, undefined, controller.signal);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoaded({ dealId: reqDealId, res });
      setDataInvalidated(false);
      setRolesInvalidated(false);
      const visibilityChanged = reconcileDrafts(res, reqDealId);
      setLoading(false);
      const allRoles = [...res.inAccountRoles, ...res.externalRoles];
      const canEditRolesNow = Boolean(
        res.selectedDeal?.canEditRoles
        && typeof res.selectedDeal.contactRolesToken === 'string'
        && res.selectedDeal.contactRolesToken.length > 0,
      );
      const roleSig = `canEdit:${canEditRolesNow ? 1 : 0}\n` + [...allRoles]
        .sort((a, b) => a.contactId.localeCompare(b.contactId))
        .map((r) => JSON.stringify([
          r.contactId,
          r.contactName,
          r.contactTitle === undefined ? null : r.contactTitle,
          r.contactDepartment === undefined ? null : r.contactDepartment,
          r.contactEmail === undefined ? null : r.contactEmail,
          r.role,
          Boolean(r.isPrimary),
          r.note ?? '',
        ]))
        .join('\n');
      onLoadSuccessRef.current?.(allRoles.map((r) => r.contactId), tick, roleSig);
      if (visibilityChanged) {
        onVisibilityInvalidatedRef.current?.('data_changed');
      }
    } catch (e) {
      if (isAbortError(e) || !mountedRef.current || seq !== loadSeqRef.current) return;
      setNotice(null);
      if (e instanceof ApiError && e.status === 404 && mode === 'account' && reqDealId !== '') {
        // Hide stale contacts until account-only GET confirms visibility, while keeping independent manager draft internally.
        pendingRoleConflictRef.current = null;
        setRoleDraft(null);
        if (!managerDraftRef.current) {
          setSelectedContactId(null);
          scheduleFocusRestore();
        }
        setPendingAction((cur) => (cur && (cur.kind === 'switch_deal' || cur.kind === 'open_role' || cur.kind === 'close_role' || cur.kind === 'remove_role') ? null : cur));
        setDataInvalidated(true);
        setRolesInvalidated(true);
        setLoadError('');
        setLoadErrorRetryable(false);
        setActionError('選択した商談または対象が見つからないか閲覧できなくなったため、取引先のみの表示で再確認しています。');
        preserveActionErrorOnceRef.current = true;
        onVisibilityInvalidatedRef.current?.('data_changed');
        setSelectedDealId('');
        return;
      }
      const isAccessLost = e instanceof ApiError && (e.status === 403 || e.status === 404);
      onLoadErrorRef.current?.(isAccessLost);
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        setLoaded(null);
        setDataInvalidated(true);
        setRolesInvalidated(true);
        setManagerDraft(null);
        setRoleDraft(null);
        setSelectedContactId(null);
        setPendingAction(null);
        pendingManagerConflictRef.current = null;
        pendingRoleConflictRef.current = null;
        setLoadErrorRetryable(false);
        scheduleFocusRestore();
        onVisibilityInvalidatedRef.current?.('access_lost');
      } else {
        setDataInvalidated(true);
        setRolesInvalidated(true);
        setLoadErrorRetryable(true);
      }
      setLoadError((e as Error).message);
      setLoading(false);
    }
  }, [mode, accountId, dealId, reconcileDrafts]);

  useEffect(() => {
    void load();
  }, [load, expectedDealId, refreshKey]);

  useEffect(() => {
    if (invalidationRev === prevInvalidationRevRef.current) return;
    prevInvalidationRevRef.current = invalidationRev;
    setDataInvalidated(true);
    setRolesInvalidated(true);
    setNotice(null);
    void load();
  }, [invalidationRev, load]);

  useEffect(() => {
    if (mode === 'account') {
      onSelectedDealChangeRef.current?.(selectedDealId);
    }
  }, [mode, selectedDealId]);

  const layout = useMemo(
    () => buildRelationMapLayout(visibleData?.contacts ?? [], Boolean(visibleData?.canReadReportsTo)),
    [visibleData?.contacts, visibleData?.canReadReportsTo],
  );

  // Collision-safe unique accessible descriptors & visual suffixes across own contacts and external roles.
  const { labels: descriptorByContactId, suffixes: suffixByContactId } = useMemo(() => {
    const entries: Array<{ id: string; base: string }> = [];
    const seenIds = new Set<string>();
    for (const c of layout.orderedContacts) {
      seenIds.add(c.id);
      entries.push({ id: c.id, base: buildBaseDescriptor({ name: c.name, title: c.title, department: c.department }) });
    }
    for (const r of externalRoles) {
      if (!seenIds.has(r.contactId)) {
        seenIds.add(r.contactId);
        entries.push({
          id: r.contactId,
          base: buildBaseDescriptor({
            name: r.contactName,
            title: r.contactTitle,
            department: r.contactDepartment,
            accountName: r.accountName,
          }),
        });
      }
    }
    return assignUniqueLabels(entries);
  }, [layout.orderedContacts, externalRoles]);

  const { labels: archivedManagerLabelById, suffixes: archivedManagerSuffixById } = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of visibleData?.contacts ?? []) {
      if (c.reportsToStatus === 'archived' && c.archivedManager && !seen.has(c.archivedManager.id)) {
        seen.set(c.archivedManager.id, c.archivedManager.name);
      }
    }
    const entries = [...seen.entries()]
      .sort((a, b) => a[1].localeCompare(b[1], 'ja') || a[0].localeCompare(b[0]))
      .map(([id, name]) => ({ id, base: name }));
    return assignUniqueLabels(entries);
  }, [visibleData?.contacts]);

  const noticeText = useMemo(() => {
    if (!visibleData || !notice) return null;
    const desc = descriptorByContactId.get(notice.contactId);
    if (!desc) return null;
    if (notice.kind === 'manager_updated') return `${desc} の上司を更新しました。`;
    if (notice.kind === 'role_created') return `${desc} の役割を登録しました。`;
    if (notice.kind === 'role_updated') return `${desc} の役割を更新しました。`;
    return `${desc} の役割を外しました。`;
  }, [visibleData, notice, descriptorByContactId]);

  const descriptorOf = (contactId: string, fallbackName: string): string => (
    descriptorByContactId.get(contactId) ?? fallbackName
  );
  const visualNameOf = (contactId: string, name: string): string => (
    `${name}${suffixByContactId.get(contactId) ?? ''}`
  );

  const hasDirtyOtherThan = (targetContactId: string): boolean => (
    Boolean((managerDraft && managerDraft.contactId !== targetContactId && managerDirty)
      || (roleDraft && roleDraft.contactId !== targetContactId && roleDirty))
  );

  const doOpenManagerEditor = (contactId: string, triggerEl?: HTMLElement | null) => {
    const contact = contactById.get(contactId);
    if (!contact || contact.anonymized || !visibleData?.canReadReportsTo || !visibleData?.canEditReportsTo) return;
    if (triggerEl !== undefined) lastTriggerRef.current = triggerEl;
    if (roleDraft && roleDraft.contactId !== contactId) setRoleDraft(null);
    pendingManagerConflictRef.current = null;
    const initialMgr = contact.reportsToStatus === 'archived' && contact.archivedManager
      ? KEEP_ARCHIVED_MANAGER
      : contact.reportsToStatus === 'active' && contact.reportsToContactId
        ? contact.reportsToContactId
        : '';
    setSelectedContactId(contact.id);
    setManagerDraft({
      contactId: contact.id,
      baseVersion: contact.version,
      initialReportsToContactId: initialMgr,
      reportsToContactId: initialMgr,
      staleConflict: false,
    });
    setActionError('');
    setNotice(null);
    focusEditor();
  };

  const doOpenRoleEditor = (contactId: string, triggerEl?: HTMLElement | null) => {
    if (!roleOpsEnabled || !selectedDeal || !activeToken) return;
    const existing = allRoleByContactId.get(contactId);
    const contact = contactById.get(contactId);
    if (!contact && !existing) return;
    if (contact?.anonymized || (!contact && existing?.anonymized)) return;
    if (triggerEl !== undefined) lastTriggerRef.current = triggerEl;
    if (managerDraft && managerDraft.contactId !== contactId) setManagerDraft(null);
    pendingRoleConflictRef.current = null;
    setSelectedContactId(contactId);
    setRoleDraft(existing
      ? {
        mode: 'edit',
        dealId: selectedDeal.id,
        contactId,
        baseToken: activeToken,
        initialRole: existing.role,
        initialIsPrimary: existing.isPrimary,
        initialNote: existing.note,
        role: existing.role,
        isPrimary: existing.isPrimary,
        note: existing.note,
        staleConflict: false,
      }
      : {
        mode: 'create',
        dealId: selectedDeal.id,
        contactId,
        baseToken: activeToken,
        initialRole: 'influencer',
        initialIsPrimary: false,
        initialNote: '',
        role: 'influencer',
        isPrimary: false,
        note: '',
        staleConflict: false,
      });
    setActionError('');
    setNotice(null);
    focusEditor();
  };

  const requestOpenManagerEditor = (contact: RelationMapContact) => {
    if (!managerOpsEnabled) return;
    if (managerDraft?.contactId === contact.id) {
      setSelectedContactId(contact.id);
      focusEditor();
      return;
    }
    const triggerEl = document.activeElement as HTMLElement | null;
    if (hasDirtyOtherThan(contact.id)) {
      setPendingAction({ kind: 'open_manager', contactId: contact.id, triggerEl });
      return;
    }
    setPendingAction(null);
    doOpenManagerEditor(contact.id, triggerEl);
  };

  const requestOpenRoleEditor = (contactId: string) => {
    if (!roleOpsEnabled || !selectedDeal || !activeToken) return;
    if (roleDraft?.dealId === selectedDeal.id && roleDraft?.contactId === contactId) {
      setSelectedContactId(contactId);
      focusEditor();
      return;
    }
    const triggerEl = document.activeElement as HTMLElement | null;
    if (hasDirtyOtherThan(contactId)) {
      setPendingAction({ kind: 'open_role', contactId, triggerEl });
      return;
    }
    setPendingAction(null);
    doOpenRoleEditor(contactId, triggerEl);
  };

  const requestSelectContactCard = (contact: RelationMapContact) => {
    if (busy || loading) return;
    if (managerOpsEnabled && !contact.anonymized) {
      requestOpenManagerEditor(contact);
      return;
    }
    if (roleOpsEnabled && !contact.anonymized) {
      requestOpenRoleEditor(contact.id);
      return;
    }
    if (hasDirtyOtherThan(contact.id)) {
      setPendingAction({ kind: 'select_contact', contactId: contact.id });
      return;
    }
    setPendingAction(null);
    if (managerDraft && managerDraft.contactId !== contact.id) setManagerDraft(null);
    if (roleDraft && roleDraft.contactId !== contact.id) setRoleDraft(null);
    setSelectedContactId(contact.id);
  };

  const doCloseManager = () => {
    pendingManagerConflictRef.current = null;
    setManagerDraft(null);
    if (!roleDraftRef.current) {
      setSelectedContactId(null);
      scheduleFocusRestore();
    } else {
      focusEditor();
    }
  };

  const doCloseRole = () => {
    pendingRoleConflictRef.current = null;
    setRoleDraft(null);
    if (!managerDraftRef.current) {
      setSelectedContactId(null);
      scheduleFocusRestore();
    } else {
      focusEditor();
    }
  };

  const requestCloseManager = () => {
    if (busy) return;
    if (managerDirty) {
      setPendingAction({ kind: 'close_manager' });
      return;
    }
    setPendingAction(null);
    doCloseManager();
  };

  const requestCloseRole = () => {
    if (busy) return;
    if (roleDirty) {
      setPendingAction({ kind: 'close_role' });
      return;
    }
    setPendingAction(null);
    doCloseRole();
  };

  const applyDealSwitch = (nextDealId: string) => {
    pendingRoleConflictRef.current = null;
    setPendingAction(null);
    setRoleDraft(null);
    if (!managerDraftRef.current) setSelectedContactId(null);
    setNotice(null);
    setActionError('');
    setSelectedDealId(nextDealId);
  };

  const handleDealSelectChange = (nextDealId: string) => {
    if (busy || nextDealId === selectedDealId) return;
    if (roleDirty) {
      setPendingAction({ kind: 'switch_deal', nextDealId });
      return;
    }
    applyDealSwitch(nextDealId);
  };

  const saveManager = async () => {
    const draft = managerDraftRef.current;
    if (!draft || !managerOpsEnabled) return;
    if (draft.reportsToContactId === KEEP_ARCHIVED_MANAGER) return;
    const contact = contactById.get(draft.contactId);
    if (!contact || contact.anonymized) return;
    const startedDealId = expectedDealIdRef.current;
    setPendingAction(null);
    setBusy(true);
    setActionError('');
    setNotice(null);
    let writeOk = false;
    let shouldReload = false;
    try {
      await api('PUT', `/contacts/${draft.contactId}/reports-to`, {
        version: draft.baseVersion,
        reportsToContactId: draft.reportsToContactId || null,
      });
      writeOk = true;
      shouldReload = expectedDealIdRef.current === startedDealId;
      if (!mountedRef.current) return;
      pendingManagerConflictRef.current = null;
      setManagerDraft(null);
      if (!roleDraftRef.current) {
        setSelectedContactId(null);
        scheduleFocusRestore();
      }
      setNotice({ kind: 'manager_updated', contactId: contact.id });
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'LOCK_CONFLICT') {
          setActionError('ほかの処理と重なりました。入力内容はそのまま残っています。もう一度お試しください。');
        } else {
          pendingManagerConflictRef.current = { contactId: draft.contactId };
          setActionError('ほかの人が先に更新しました。最新の内容を読み直しましたので、もう一度お試しください。');
          shouldReload = true;
        }
      } else if (
        e instanceof ApiError
        && (e.status === 403 || e.status === 404 || (e.status === 422 && (e.code === 'CONTACT_ANONYMIZED' || e.code === 'FIELD_NOT_ALLOWED')))
      ) {
        pendingManagerConflictRef.current = null;
        setManagerDraft(null);
        if (!roleDraftRef.current) {
          setSelectedContactId(null);
          scheduleFocusRestore();
        }
        setNotice(null);
        setDataInvalidated(true);
        if (e.status === 403 || e.status === 404) setLoaded(null);
        setActionError(e.message);
        onVisibilityInvalidatedRef.current?.(e.status === 422 ? 'data_changed' : 'access_lost');
        shouldReload = true;
      } else {
        setActionError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (writeOk) onDataChanged?.();
    if (shouldReload) void load({ keepActionError: true });
  };

  const saveRole = async () => {
    const draft = roleDraftRef.current;
    if (!draft || !roleOpsEnabled || !selectedDeal || draft.dealId !== selectedDeal.id) return;
    const startedDealId = draft.dealId;
    setPendingAction(null);
    setBusy(true);
    setActionError('');
    setNotice(null);
    let writeOk = false;
    let shouldReload = false;
    try {
      if (draft.mode === 'create') {
        await api('POST', `/deals/${draft.dealId}/contacts`, {
          contactId: draft.contactId,
          role: draft.role,
          isPrimary: draft.isPrimary,
          note: draft.note.trim(),
          contactRolesToken: draft.baseToken,
        });
      } else {
        await api('PATCH', `/deals/${draft.dealId}/contacts/${draft.contactId}`, {
          role: draft.role,
          isPrimary: draft.isPrimary,
          note: draft.note.trim(),
          contactRolesToken: draft.baseToken,
        });
      }
      writeOk = true;
      shouldReload = expectedDealIdRef.current === startedDealId;
      if (!mountedRef.current) return;
      pendingRoleConflictRef.current = null;
      setRoleDraft(null);
      if (!managerDraftRef.current) {
        setSelectedContactId(null);
        scheduleFocusRestore();
      }
      setNotice({ kind: draft.mode === 'create' ? 'role_created' : 'role_updated', contactId: draft.contactId });
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          pendingRoleConflictRef.current = { dealId: draft.dealId, contactId: draft.contactId, kind: 'stale' };
          setActionError('ほかの人が先に更新しました。入力内容は保持していますので、最新の内容を確認してからもう一度お試しください。');
          shouldReload = true;
        } else if (e.code === 'CONTACT_ROLE_EXISTS') {
          pendingRoleConflictRef.current = { dealId: draft.dealId, contactId: draft.contactId, kind: 'exists' };
          setActionError('この担当者はすでに登録されています。入力内容を保持したまま編集モードに切り替えましたので、内容を確認してからもう一度お試しください。');
          shouldReload = true;
        } else if (e.code === 'LOCK_CONFLICT') {
          setActionError('ほかの処理と重なりました。入力内容はそのまま残っています。もう一度お試しください。');
        } else {
          setActionError(e.message);
        }
      } else if (
        e instanceof ApiError
        && (e.status === 403 || e.status === 404 || (e.status === 422 && (e.code === 'CONTACT_ANONYMIZED' || e.code === 'FIELD_NOT_ALLOWED')))
      ) {
        pendingRoleConflictRef.current = null;
        setRoleDraft(null);
        if (!managerDraftRef.current) {
          setSelectedContactId(null);
          scheduleFocusRestore();
        }
        setNotice(null);
        if (mode === 'account' && selectedDealId !== '' && (e.status === 403 || e.status === 404)) {
          setDataInvalidated(true);
          setRolesInvalidated(true);
        } else {
          setDataInvalidated(true);
          if (e.status === 403 || e.status === 404) setLoaded(null);
        }
        setActionError(e.message);
        onVisibilityInvalidatedRef.current?.(e.status === 422 ? 'data_changed' : 'access_lost');
        shouldReload = true;
      } else {
        setActionError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (writeOk) onDataChanged?.();
    if (shouldReload) void load({ keepActionError: true });
  };

  const removeRole = async (target: { dealId: string; contactId: string; contactName: string; baseToken: string }) => {
    if (!roleOpsEnabled || !selectedDeal || selectedDeal.id !== target.dealId || activeToken !== target.baseToken) return;
    setPendingAction(null);
    setBusy(true);
    setActionError('');
    setNotice(null);
    let writeOk = false;
    let shouldReload = false;
    try {
      await api('DELETE', `/deals/${target.dealId}/contacts/${target.contactId}`, {
        contactRolesToken: target.baseToken,
      });
      writeOk = true;
      shouldReload = expectedDealIdRef.current === target.dealId;
      if (!mountedRef.current) return;
      if (roleDraftRef.current?.dealId === target.dealId && roleDraftRef.current?.contactId === target.contactId) {
        pendingRoleConflictRef.current = null;
        setRoleDraft(null);
        if (!managerDraftRef.current) {
          setSelectedContactId(null);
          scheduleFocusRestore();
        }
      }
      setNotice({ kind: 'role_removed', contactId: target.contactId });
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          pendingRoleConflictRef.current = { dealId: target.dealId, contactId: target.contactId, kind: 'stale' };
          setActionError('ほかの人が先に更新しました。最新の一覧を確認してからもう一度お試しください。');
          shouldReload = true;
        } else if (e.code === 'LOCK_CONFLICT') {
          setActionError('ほかの処理と重なりました。もう一度お試しください。');
        } else {
          setActionError(e.message);
        }
      } else if (
        e instanceof ApiError
        && (e.status === 403 || e.status === 404 || (e.status === 422 && (e.code === 'CONTACT_ANONYMIZED' || e.code === 'FIELD_NOT_ALLOWED')))
      ) {
        if (roleDraftRef.current?.dealId === target.dealId && roleDraftRef.current?.contactId === target.contactId) {
          pendingRoleConflictRef.current = null;
          setRoleDraft(null);
          if (!managerDraftRef.current) {
            setSelectedContactId(null);
            scheduleFocusRestore();
          }
        }
        setNotice(null);
        if (mode === 'account' && selectedDealId !== '' && (e.status === 403 || e.status === 404)) {
          setDataInvalidated(true);
          setRolesInvalidated(true);
        } else {
          setDataInvalidated(true);
          if (e.status === 403 || e.status === 404) setLoaded(null);
        }
        setActionError(e.message);
        onVisibilityInvalidatedRef.current?.(e.status === 422 ? 'data_changed' : 'access_lost');
        shouldReload = true;
      } else {
        setActionError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (writeOk) onDataChanged?.();
    if (shouldReload) void load({ keepActionError: true });
  };

  const requestRemoveRole = (roleRow: RelationMapRole) => {
    if (!roleOpsEnabled || !selectedDeal || !activeToken) return;
    if (roleDraft?.dealId === selectedDeal.id && roleDraft?.contactId === roleRow.contactId && roleDirty) {
      setPendingAction({
        kind: 'remove_role',
        dealId: selectedDeal.id,
        roleId: roleRow.id,
        contactId: roleRow.contactId,
        contactName: roleRow.contactName,
        baseToken: activeToken,
      });
      return;
    }
    void removeRole({
      dealId: selectedDeal.id,
      contactId: roleRow.contactId,
      contactName: roleRow.contactName,
      baseToken: activeToken,
    });
  };

  const confirmPendingAction = () => {
    if (busy || loading || !pendingAction) return;
    const action = pendingAction;
    setPendingAction(null);
    if (action.kind === 'switch_deal') {
      if (action.nextDealId !== '' && !(visibleData?.deals ?? []).some((d) => d.id === action.nextDealId)) {
        setActionError('切り替え先の商談は現在表示できないため、元の入力を保持しました。');
        return;
      }
      applyDealSwitch(action.nextDealId);
    }
    else if (action.kind === 'open_manager') {
      const target = contactById.get(action.contactId);
      if (!managerOpsEnabled || !target || target.anonymized) {
        setActionError('切り替え先の担当者は現在編集できないため、元の入力を保持しました。');
        return;
      }
      doOpenManagerEditor(action.contactId, action.triggerEl);
    } else if (action.kind === 'open_role') {
      const targetContact = contactById.get(action.contactId);
      const targetRole = allRoleByContactId.get(action.contactId);
      const targetOk = Boolean(roleOpsEnabled && selectedDeal && activeToken && ((targetContact && !targetContact.anonymized) || (!targetContact && targetRole && !targetRole.anonymized)));
      if (!targetOk) {
        setActionError('切り替え先の担当者は現在編集できないため、元の入力を保持しました。');
        return;
      }
      doOpenRoleEditor(action.contactId, action.triggerEl);
    } else if (action.kind === 'select_contact') {
      if (!contactById.has(action.contactId)) {
        setActionError('切り替え先の担当者は現在表示できないため、元の入力を保持しました。');
        return;
      }
      setManagerDraft(null);
      setRoleDraft(null);
      setSelectedContactId(action.contactId);
    } else if (action.kind === 'close_manager') doCloseManager();
    else if (action.kind === 'close_role') doCloseRole();
    else if (action.kind === 'remove_role') {
      void removeRole({
        dealId: action.dealId,
        contactId: action.contactId,
        contactName: action.contactName,
        baseToken: action.baseToken,
      });
    }
  };

  const managerEditingContact = managerDraft ? contactById.get(managerDraft.contactId) ?? null : null;
  const blockedManagerIds = useMemo(() => {
    if (!managerEditingContact || !visibleData) return new Set<string>();
    return visibleDescendantIds(visibleData.contacts, managerEditingContact.id);
  }, [managerEditingContact, visibleData]);

  const roleEditingContact = roleDraft ? contactById.get(roleDraft.contactId) ?? null : null;
  const roleEditingName = roleEditingContact?.name ?? liveRoleExisting?.contactName ?? null;
  const roleEditingDesc = roleDraft && roleEditingName ? descriptorOf(roleDraft.contactId, roleEditingName) : null;
  const showRoleEditor = Boolean(
    visibleData
    && roleDraft
    && selectedDeal
    && activeToken
    && roleDraft.dealId === selectedDeal.id
    && roleEditingName
    && ((roleEditingContact && !roleEditingContact.anonymized) || (!roleEditingContact && liveRoleExisting && !liveRoleExisting.anonymized)),
  );

  const managerLabelOf = (c: RelationMapContact): string => {
    if (c.reportsToStatus === 'archived' && c.archivedManager) {
      return `アーカイブ済みの上司: ${archivedManagerLabelById.get(c.archivedManager.id) ?? c.archivedManager.name}`;
    }
    if (c.reportsToStatus === 'active' && c.reportsToContactId) {
      const m = contactById.get(c.reportsToContactId);
      return m ? descriptorOf(m.id, m.name) : '未設定';
    }
    return '未設定';
  };

  const selectedContact = selectedContactId ? contactById.get(selectedContactId) ?? null : null;
  const showManagerEditor = Boolean(
    visibleData && managerDraft && managerEditingContact && visibleData.canReadReportsTo && visibleData.canEditReportsTo && !managerEditingContact.anonymized,
  );
  const managerEditingDesc = managerEditingContact ? descriptorOf(managerEditingContact.id, managerEditingContact.name) : null;
  const showEditorPanel = Boolean(visibleData && (showManagerEditor || showRoleEditor || selectedContact));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 ref={headingRef} tabIndex={-1} className="flex items-center gap-1.5 text-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent">
            <Network className="size-4" />
            人脈マップ
          </h3>
          {visibleData && (
            <p className="mt-0.5 text-xs text-fu-muted">
              {visibleData.account.name}・閲覧できる担当者 {visibleData.contacts.length} 名
              {!visibleData.canReadReportsTo && '（上司項目の閲覧権限がないため一覧表示）'}
            </p>
          )}
        </div>
        {mode === 'account' && visibleData && (
          <div className="flex flex-col gap-1">
            <label htmlFor={dealSelectId} className="text-xs font-medium text-fu-body">商談の役割を重ねて表示</label>
            <select
              id={dealSelectId}
              disabled={busy}
              value={selectedDealId}
              onChange={(e) => handleDealSelectChange(e.target.value)}
              className={selectClass}
            >
              <option value="">選択しない（上司関係のみ）</option>
              {visibleData.deals.map((d) => (
                <option key={d.id} value={d.id}>{d.name}（{stageLabelOf(d.stage, d.id)}）</option>
              ))}
            </select>
          </div>
        )}
        {mode === 'deal' && visibleData && selectedDeal && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-fu-muted">対象商談:</span>
            <span className="font-medium text-fu-ink">{selectedDeal.name}</span>
            <Badge tone="plain">{stageLabelOf(selectedDeal.stage, selectedDeal.id)}</Badge>
          </div>
        )}
      </div>

      {!rolesSyncBlocked && pendingAction !== null && !busy && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-fu-md border border-fu-line bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
          <span>{pendingActionMessage(pendingAction)}</span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" disabled={busy || loading} onClick={() => { setPendingAction(null); (editorRef.current ?? headingRef.current)?.focus(); }}>キャンセル</Button>
            <Button size="sm" variant="primary" disabled={busy || loading} onClick={confirmPendingAction}>{pendingActionConfirmLabel(pendingAction)}</Button>
          </div>
        </div>
      )}

      {rolesSyncState === 'reconciling' && (
        <p role="status" className="rounded-fu-md bg-fu-sunken px-3 py-2 text-center text-xs text-fu-muted">人脈マップと関係者情報の内容を照合しています…</p>
      )}
      {rolesSyncState === 'blocked' && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
          <span className="flex-1">人脈マップと関係者情報の内容が一致しないため、表示と編集を一時停止しています。再試行して最新状態を確認してください。</span>
          {onRetryRolesSync && <Button size="sm" onClick={onRetryRolesSync}>再試行</Button>}
        </div>
      )}
      {loading && <p role="status" className="rounded-fu-md bg-fu-sunken px-3 py-2 text-center text-xs text-fu-muted">人脈マップを読み込んでいます…</p>}
      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
          <span className="flex-1">{loadError}</span>
          {loadErrorRetryable && <Button size="sm" onClick={() => void load()}>再試行</Button>}
        </div>
      )}
      {actionError && <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{actionError}</p>}
      {noticeText && <p role="status" aria-live="polite" className="rounded-fu-md bg-fu-positive-soft px-3 py-2 text-xs text-fu-positive-text">{noticeText}</p>}

      {visibleData && (
        <>
          {visibleData.contacts.length === 0 ? (
            <Empty>この取引先に、あなたが閲覧できる担当者は登録されていません。</Empty>
          ) : (
            <>
              <figure className="rounded-fu-md border border-fu-line bg-fu-sunken/40 p-3">
                <figcaption className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-fu-muted">
                  <span>
                    {visibleData.canReadReportsTo ? '上司・部下関係図（カードを選択して詳細・編集）' : '担当者一覧図（カードを選択して詳細・編集）'}
                    {selectedDeal ? ` — ${selectedDeal.name} の役割を表示中` : ''}
                  </span>
                  <span>外部通信なし（SVG/HTML 描画）</span>
                </figcaption>
                <div className="overflow-x-auto pb-1">
                  <div className="relative" style={{ width: `${layout.width}px`, height: `${layout.height}px` }}>
                    <svg
                      role="img"
                      aria-labelledby={svgTitleId}
                      width={layout.width}
                      height={layout.height}
                      viewBox={`0 0 ${layout.width} ${layout.height}`}
                      className="pointer-events-none block"
                    >
                      <title id={svgTitleId}>
                        {visibleData.account.name} の人脈マップ（担当者 {visibleData.contacts.length} 名{layout.edges.length > 0 ? `、階層接続 ${layout.edges.length} 本` : ''}）
                      </title>
                      {layout.edges.map((edge) => (
                        <path
                          key={edge.key}
                          d={edge.path}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          className="text-fu-line-strong"
                        />
                      ))}
                    </svg>
                    {layout.nodes.map((node) => {
                      if (node.kind === 'archived_manager') {
                        const archSuffix = archivedManagerSuffixById.get(node.managerId);
                        return (
                          <div
                            key={node.key}
                            style={{ left: `${node.x}px`, top: `${node.y}px`, width: `${NODE_WIDTH}px`, height: `${NODE_HEIGHT}px` }}
                            className="absolute flex flex-col justify-between rounded-fu-md border border-dashed border-fu-line-strong bg-fu-sunken px-3 py-2 text-left"
                          >
                            <div className="min-w-0">
                              <p className="flex items-center gap-0.5 text-xs font-medium text-fu-body">
                                <span className="min-w-0 truncate">{node.name}</span>
                                {archSuffix && <span className="shrink-0 text-[11px] font-normal text-fu-muted">{archSuffix}</span>}
                              </p>
                              <p className="mt-0.5 text-[11px] text-fu-muted">編集対象外（参照のみ）</p>
                            </div>
                            <Badge tone="plain">アーカイブ済みの上司</Badge>
                          </div>
                        );
                      }
                      const c = node.contact;
                      const roleInfo = roleByContactId.get(c.id);
                      const isSelected = selectedContactId === c.id;
                      const desc = descriptorOf(c.id, c.name);
                      const ariaParts = [
                        desc,
                        roleInfo ? `役割: ${ROLE_LABELS[roleInfo.role]}` : '',
                        roleInfo?.isPrimary ? '主担当' : '',
                        c.anonymized ? '匿名化済み' : '',
                      ].filter(Boolean);
                      return (
                        <button
                          key={node.key}
                          type="button"
                          disabled={busy || loading}
                          aria-pressed={isSelected}
                          aria-label={ariaParts.join('、')}
                          onClick={() => requestSelectContactCard(c)}
                          style={{ left: `${node.x}px`, top: `${node.y}px`, width: `${NODE_WIDTH}px`, minHeight: `${NODE_HEIGHT}px` }}
                          className={cn(
                            'absolute flex flex-col justify-between rounded-fu-md border bg-fu-surface px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent disabled:opacity-60',
                            isSelected ? 'border-fu-accent bg-fu-accent-soft/40' : 'border-fu-line-strong hover:bg-fu-hover',
                          )}
                        >
                          <div className="min-w-0">
                            <p className="flex items-center gap-0.5 text-xs font-medium text-fu-ink">
                              <span className="min-w-0 truncate">{c.name}</span>
                              {suffixByContactId.get(c.id) && <span className="shrink-0 text-[11px] font-normal text-fu-muted">{suffixByContactId.get(c.id)}</span>}
                            </p>
                            {(c.title || c.department) && (
                              <p className="truncate text-[11px] text-fu-muted">
                                {[c.title, c.department].filter(Boolean).join('・')}
                              </p>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {roleInfo && <Badge tone={ROLE_BADGE_TONE[roleInfo.role]}>{ROLE_LABELS[roleInfo.role]}</Badge>}
                            {roleInfo?.isPrimary && <Badge tone="yellow">主担当</Badge>}
                            {c.anonymized && <Badge tone="plain">匿名化済み</Badge>}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </figure>

              <div tabIndex={0} role="region" aria-labelledby={tableCaptionId} className="overflow-x-auto rounded-fu-md border border-fu-line">
                <table className="w-full text-left text-xs">
                  <caption id={tableCaptionId} className="bg-fu-sunken px-3 py-2 text-left text-xs font-medium text-fu-body">
                    人脈マップ一覧（{visibleData.account.name}・{layout.orderedContacts.length} 名）
                  </caption>
                  <thead className="border-t border-fu-line bg-fu-sunken text-fu-muted">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">担当者</th>
                      <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">役職・部署</th>
                      {visibleData.canReadReportsTo && <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">上司</th>}
                      {selectedDeal && <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">商談での役割</th>}
                      <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-fu-line bg-fu-surface">
                    {layout.orderedContacts.map((c) => {
                      const roleInfo = roleByContactId.get(c.id);
                      const depth = layout.depthByContactId.get(c.id) ?? 0;
                      const desc = descriptorOf(c.id, c.name);
                      const canEditMgr = visibleData.canReadReportsTo && visibleData.canEditReportsTo && !c.anonymized;
                      const canEditRole = Boolean(selectedDeal && activeToken && !c.anonymized);
                      const canDeleteRole = Boolean(selectedDeal && activeToken && roleInfo);
                      const roleActionText = roleInfo ? '役割を編集' : '役割を登録';
                      return (
                        <tr key={c.id} className={cn(selectedContactId === c.id && 'bg-fu-accent-soft/30')}>
                          <th scope="row" className="px-3 py-2 font-medium text-fu-ink whitespace-nowrap">
                            {visibleData.canReadReportsTo && depth > 0 && <span className="mr-1 text-fu-muted">{'└'.padStart(depth, '　')}</span>}
                            {visualNameOf(c.id, c.name)}
                            {c.anonymized && <span className="ml-1.5"><Badge tone="plain">匿名化済み</Badge></span>}
                          </th>
                          <td className="px-3 py-2 text-fu-body">{[c.title, c.department].filter(Boolean).join('・') || '—'}</td>
                          {visibleData.canReadReportsTo && <td className="px-3 py-2 text-fu-body">{managerLabelOf(c)}</td>}
                          {selectedDeal && (
                            <td className="px-3 py-2">
                              {roleInfo ? (
                                <div className="space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <Badge tone={ROLE_BADGE_TONE[roleInfo.role]}>{ROLE_LABELS[roleInfo.role]}</Badge>
                                    {roleInfo.isPrimary && <Badge tone="yellow">主担当</Badge>}
                                  </div>
                                  {roleInfo.note && <p className="text-[11px] text-fu-muted">{roleInfo.note}</p>}
                                </div>
                              ) : (
                                <span className="text-fu-muted">未登録</span>
                              )}
                            </td>
                          )}
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {canEditMgr && (
                                <Button size="sm" disabled={!managerOpsEnabled} aria-label={`${desc} の上司を変更`} onClick={() => requestOpenManagerEditor(c)}>
                                  上司を変更
                                </Button>
                              )}
                              {canEditRole && (
                                <Button
                                  size="sm"
                                  disabled={!roleOpsEnabled}
                                  aria-label={`${desc} の${roleActionText}`}
                                  onClick={() => requestOpenRoleEditor(c.id)}
                                >
                                  {roleActionText}
                                </Button>
                              )}
                              {canDeleteRole && roleInfo && (
                                <Button
                                  size="sm"
                                  disabled={!roleOpsEnabled}
                                  aria-label={`${desc} の役割を外す`}
                                  onClick={() => requestRemoveRole(roleInfo)}
                                >
                                  役割を外す
                                </Button>
                              )}
                              {!canEditMgr && !canEditRole && !canDeleteRole && <span className="text-fu-muted">—</span>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {showEditorPanel && (
            <div
              ref={editorRef}
              tabIndex={-1}
              className="rounded-fu-md border border-fu-line bg-fu-surface p-3 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent"
            >
              <fieldset disabled={busy || loading} className="contents">
                {showManagerEditor && managerDraft && managerEditingContact && managerEditingDesc && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-medium text-fu-ink">上司を設定: {managerEditingDesc}</h4>
                      <Button size="sm" aria-label={`${managerEditingDesc} の上司編集を閉じる`} onClick={requestCloseManager}>閉じる</Button>
                    </div>
                    {managerDraft.staleConflict && (
                      <p role="status" className="rounded-fu-md bg-fu-warning-soft px-2.5 py-1.5 text-[11px] text-fu-warning-text">
                        最新の上司情報（現在: {managerLabelOf(managerEditingContact)}）を読み直しました。内容を確認してからもう一度保存してください。
                      </p>
                    )}
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="flex flex-col gap-1">
                        <label htmlFor={mgrSelectId} className="text-xs text-fu-body">上司</label>
                        <select
                          id={mgrSelectId}
                          value={managerDraft.reportsToContactId}
                          onChange={(e) => setManagerDraft((prev) => (prev ? { ...prev, reportsToContactId: e.target.value } : prev))}
                          className={selectClass}
                        >
                          {managerEditingContact.reportsToStatus === 'archived' && managerEditingContact.archivedManager && (
                            <option value={KEEP_ARCHIVED_MANAGER}>
                              現在のまま（アーカイブ済みの上司: {archivedManagerLabelById.get(managerEditingContact.archivedManager.id) ?? managerEditingContact.archivedManager.name}）
                            </option>
                          )}
                          <option value="">未設定（解除）</option>
                          {visibleData.contacts
                            .filter((cand) => !cand.anonymized && !blockedManagerIds.has(cand.id))
                            .map((cand) => (
                              <option key={cand.id} value={cand.id}>
                                {descriptorOf(cand.id, cand.name)}
                              </option>
                            ))}
                        </select>
                      </div>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!managerOpsEnabled || managerDraft.reportsToContactId === KEEP_ARCHIVED_MANAGER}
                        onClick={() => void saveManager()}
                      >
                        上司を保存
                      </Button>
                    </div>
                  </div>
                )}

                {showRoleEditor && roleDraft && selectedDeal && activeToken && roleEditingDesc && (
                  <div className={cn('space-y-2', showManagerEditor && 'mt-3 border-t border-fu-line pt-3')}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-medium text-fu-ink">
                        {roleDraft.mode === 'create' ? '商談の役割を登録' : '商談の役割を編集'}: {roleEditingDesc}
                      </h4>
                      <Button size="sm" aria-label={`${roleEditingDesc} の役割編集を閉じる`} onClick={requestCloseRole}>閉じる</Button>
                    </div>
                    {roleDraft.staleConflict && (
                      <div role="status" className="space-y-1 rounded-fu-md bg-fu-warning-soft px-2.5 py-1.5 text-[11px] text-fu-warning-text">
                        {liveRoleExisting ? (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              現在の登録内容: {ROLE_LABELS[liveRoleExisting.role]}
                              {liveRoleExisting.isPrimary ? '・主担当' : ''}
                              {liveRoleExisting.note ? `・メモ「${liveRoleExisting.note}」` : ''}
                            </span>
                            <Button
                              size="sm"
                              onClick={() => setRoleDraft((prev) => {
                                if (!prev || !liveRoleExisting || !activeToken) return prev;
                                return {
                                  ...prev,
                                  mode: 'edit',
                                  baseToken: activeToken,
                                  role: liveRoleExisting.role,
                                  isPrimary: liveRoleExisting.isPrimary,
                                  note: liveRoleExisting.note,
                                  initialRole: liveRoleExisting.role,
                                  initialIsPrimary: liveRoleExisting.isPrimary,
                                  initialNote: liveRoleExisting.note,
                                  staleConflict: false,
                                };
                              })}
                            >
                              現在の内容を読み込む
                            </Button>
                          </div>
                        ) : (
                          <p>最新の一覧を読み直しました。入力内容を確認してからもう一度お試しください。</p>
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap items-end gap-2 text-xs">
                      <div className="flex flex-col gap-1">
                        <label htmlFor={roleSelectId} className="text-fu-body">役割</label>
                        <select
                          id={roleSelectId}
                          value={roleDraft.role}
                          onChange={(e) => setRoleDraft((prev) => (prev ? { ...prev, role: e.target.value as ContactRoleKey } : prev))}
                          className={selectClass}
                        >
                          {ROLE_KEYS.map((k) => <option key={k} value={k}>{ROLE_LABELS[k]}</option>)}
                        </select>
                      </div>
                      <label className="flex min-h-[36px] items-center gap-1.5 text-fu-body">
                        <input
                          type="checkbox"
                          checked={roleDraft.isPrimary}
                          onChange={(e) => setRoleDraft((prev) => (prev ? { ...prev, isPrimary: e.target.checked } : prev))}
                        />
                        主担当
                      </label>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={roleNoteId} className="text-fu-body">補足メモ</label>
                        <input
                          id={roleNoteId}
                          value={roleDraft.note}
                          maxLength={500}
                          onChange={(e) => setRoleDraft((prev) => (prev ? { ...prev, note: e.target.value } : prev))}
                          placeholder="補足メモ"
                          className={inputClass + ' w-48'}
                        />
                      </div>
                      <Button size="sm" variant="primary" disabled={!roleOpsEnabled} onClick={() => void saveRole()}>
                        {roleDraft.mode === 'create' ? '役割を保存' : '変更を保存'}
                      </Button>
                    </div>
                  </div>
                )}

                {!showManagerEditor && !showRoleEditor && selectedContact && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div>
                      <span className="font-medium text-fu-ink">{descriptorOf(selectedContact.id, selectedContact.name)}</span>
                      {visibleData.canReadReportsTo && <span className="ml-2 text-fu-muted">上司: {managerLabelOf(selectedContact)}</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {visibleData.canReadReportsTo && visibleData.canEditReportsTo && !selectedContact.anonymized && (
                        <Button size="sm" disabled={!managerOpsEnabled} onClick={() => requestOpenManagerEditor(selectedContact)}>上司を変更</Button>
                      )}
                      {selectedDeal && activeToken && !selectedContact.anonymized && (
                        <Button
                          size="sm"
                          disabled={!roleOpsEnabled}
                          onClick={() => requestOpenRoleEditor(selectedContact.id)}
                        >
                          {roleByContactId.has(selectedContact.id) ? '役割を編集' : '役割を登録'}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </fieldset>
            </div>
          )}

          {selectedDeal && (
            <section aria-labelledby={externalHeadingId} className="rounded-fu-md border border-fu-line bg-fu-sunken/30 p-3">
              <h4 id={externalHeadingId} className="flex items-center gap-1.5 text-xs font-medium text-fu-ink">
                <Building2 className="size-3.5" />
                他社の関係者（{externalRoles.length} 名）
              </h4>
              <p className="mt-0.5 text-[11px] text-fu-muted">
                この取引先とは別の取引先に所属する商談関係者です。階層図には含めません。
              </p>
              {externalRoles.length === 0 ? (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-fu-muted"><UsersRound className="size-3.5" />閲覧できる他社の関係者はありません。</p>
              ) : (
                <ul className="mt-2 divide-y divide-fu-line rounded-fu-md border border-fu-line bg-fu-surface">
                  {externalRoles.map((r) => {
                    const desc = descriptorOf(r.contactId, r.contactName);
                    return (
                      <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-fu-ink">
                              {r.contactName}
                              {suffixByContactId.get(r.contactId) && <span className="ml-0.5 text-[11px] font-normal text-fu-muted">{suffixByContactId.get(r.contactId)}</span>}
                            </span>
                            {(r.contactTitle || r.contactDepartment) && (
                              <span className="text-[11px] text-fu-muted">{[r.contactTitle, r.contactDepartment].filter(Boolean).join('・')}</span>
                            )}
                            {r.accountName && <Badge tone="plain">{r.accountName}</Badge>}
                            <Badge tone={ROLE_BADGE_TONE[r.role]}>{ROLE_LABELS[r.role]}</Badge>
                            {r.isPrimary && <Badge tone="yellow">主担当</Badge>}
                            {r.anonymized && <Badge tone="plain">匿名化済み</Badge>}
                          </div>
                          {r.note && <p className="mt-0.5 text-[11px] text-fu-muted">{r.note}</p>}
                        </div>
                        {activeToken && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {!r.anonymized && (
                              <Button
                                size="sm"
                                disabled={!roleOpsEnabled}
                                aria-label={`${desc} の役割を編集`}
                                onClick={() => requestOpenRoleEditor(r.contactId)}
                              >
                                役割を編集
                              </Button>
                            )}
                            <Button
                              size="sm"
                              disabled={!roleOpsEnabled}
                              aria-label={`${desc} の役割を外す`}
                              onClick={() => requestRemoveRole(r)}
                            >
                              役割を外す
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
