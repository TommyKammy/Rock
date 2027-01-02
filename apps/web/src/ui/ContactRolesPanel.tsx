import { useCallback, useEffect, useRef, useState } from 'react';
import { UsersRound } from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import { Badge, Button, inputClass, selectClass } from '@/ui/kit';

type ContactOption = { id: string; name: string; title?: string; anonymized?: boolean };
type DealContactRole = {
  id: string; contactId: string; contactName: string;
  contactTitle?: string; contactDepartment?: string; contactEmail?: string;
  role: 'decision_maker' | 'champion' | 'influencer' | 'evaluator' | 'procurement' | 'other';
  isPrimary: boolean; note: string;
};
export type RoleContactSnapshot = {
  id: string; name: string; title?: string; department?: string; email?: string;
};
type PreservedDraft = {
  contactId: string; contactName: string; role: DealContactRole['role']; isPrimary: boolean; note: string;
};

type InvalidationReason = 'access_lost' | 'data_changed';

const ROLE_LABELS: Record<DealContactRole['role'], string> = {
  decision_maker: '決裁者',
  champion: '推進者',
  influencer: '影響力あり',
  evaluator: '評価者',
  procurement: '購買・法務',
  other: 'その他',
};

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** Buying Committee panel for managing multiple contacts and their roles on a deal. */
export function ContactRolesPanel({
  dealId,
  contacts,
  contactsUnavailable = false,
  contactsError = '',
  onRetryContacts,
  refreshKey = 0,
  invalidationRev = 0,
  allocateTick,
  onChanged,
  onWillReloadAfterWrite,
  onVisibilityInvalidated,
  onLoadSuccess,
  onLoadError,
  rolesSyncState = 'ok',
  onRetryRolesSync,
  onDirtyChange,
  onBusyChange,
}: {
  dealId: string;
  contacts: ContactOption[];
  contactsUnavailable?: boolean;
  contactsError?: string;
  onRetryContacts?: () => void;
  refreshKey?: number;
  invalidationRev?: number;
  allocateTick?: () => number;
  onChanged: () => void;
  onWillReloadAfterWrite?: () => void;
  onVisibilityInvalidated?: (reason: InvalidationReason) => void;
  onLoadSuccess?: (roleContactIds: string[], tick: number, roleSig: string, roleContacts: RoleContactSnapshot[]) => void;
  onLoadError?: (accessLost: boolean) => void;
  rolesSyncState?: 'ok' | 'reconciling' | 'blocked';
  onRetryRolesSync?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  return (
    <ContactRolesPanelInner
      key={dealId}
      dealId={dealId}
      contacts={contacts}
      contactsUnavailable={contactsUnavailable}
      contactsError={contactsError}
      onRetryContacts={onRetryContacts}
      refreshKey={refreshKey}
      invalidationRev={invalidationRev}
      allocateTick={allocateTick}
      onChanged={onChanged}
      onWillReloadAfterWrite={onWillReloadAfterWrite}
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

function ContactRolesPanelInner({
  dealId,
  contacts,
  contactsUnavailable = false,
  contactsError = '',
  onRetryContacts,
  refreshKey = 0,
  invalidationRev = 0,
  allocateTick,
  onChanged,
  onWillReloadAfterWrite,
  onVisibilityInvalidated,
  onLoadSuccess,
  onLoadError,
  rolesSyncState = 'ok',
  onRetryRolesSync,
  onDirtyChange,
  onBusyChange,
}: {
  dealId: string;
  contacts: ContactOption[];
  contactsUnavailable?: boolean;
  contactsError?: string;
  onRetryContacts?: () => void;
  refreshKey?: number;
  invalidationRev?: number;
  allocateTick?: () => number;
  onChanged: () => void;
  onWillReloadAfterWrite?: () => void;
  onVisibilityInvalidated?: (reason: InvalidationReason) => void;
  onLoadSuccess?: (roleContactIds: string[], tick: number, roleSig: string, roleContacts: RoleContactSnapshot[]) => void;
  onLoadError?: (accessLost: boolean) => void;
  rolesSyncState?: 'ok' | 'reconciling' | 'blocked';
  onRetryRolesSync?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const rolesSyncBlocked = rolesSyncState !== 'ok';
  const [roles, setRoles] = useState<DealContactRole[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [draftBaseToken, setDraftBaseToken] = useState<string | null>(null);
  const [contactId, setContactId] = useState('');
  const [role, setRole] = useState<DealContactRole['role']>('influencer');
  const [isPrimary, setIsPrimary] = useState(false);
  const [note, setNote] = useState('');
  const [preservedDrafts, setPreservedDrafts] = useState<PreservedDraft[]>([]);
  const [error, setError] = useState('');
  const [loadErrorRetryable, setLoadErrorRetryable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [rolesInvalidated, setRolesInvalidated] = useState(false);
  const [busy, setBusy] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const pendingConflictRef = useRef(false);
  const prevInvalidationRevRef = useRef(invalidationRev);
  const contactIdRef = useRef(contactId);
  contactIdRef.current = contactId;
  const roleRef = useRef(role);
  roleRef.current = role;
  const isPrimaryRef = useRef(isPrimary);
  isPrimaryRef.current = isPrimary;
  const noteRef = useRef(note);
  noteRef.current = note;
  const contactsRef = useRef(contacts);
  contactsRef.current = contacts;
  const contactsUnavailableRef = useRef(contactsUnavailable);
  contactsUnavailableRef.current = contactsUnavailable;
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
  const onWillReloadAfterWriteRef = useRef(onWillReloadAfterWrite);
  onWillReloadAfterWriteRef.current = onWillReloadAfterWrite;
  const allocateTickRef = useRef(allocateTick);
  allocateTickRef.current = allocateTick;

  const resetActiveForm = useCallback(() => {
    setContactId('');
    setRole('influencer');
    setIsPrimary(false);
    setNote('');
    setDraftBaseToken(null);
  }, []);

  const clearDraft = useCallback(() => {
    resetActiveForm();
    setPreservedDrafts([]);
  }, [resetActiveForm]);

  const preserveRegisteredDraft = useCallback((targetContactId: string) => {
    const curNote = noteRef.current;
    const curIsPrimary = isPrimaryRef.current;
    const curRole = roleRef.current;
    resetActiveForm();
    const matched = contactsRef.current.find((c) => c.id === targetContactId && !c.anonymized);
    if (!matched) {
      setPreservedDrafts((prev) => prev.filter((d) => d.contactId !== targetContactId));
      return;
    }
    if (curNote.trim() !== '' || curIsPrimary || curRole !== 'influencer') {
      setPreservedDrafts((prev) => [
        ...prev.filter((d) => d.contactId !== matched.id),
        {
          contactId: matched.id,
          contactName: matched.name,
          role: curRole,
          isPrimary: curIsPrimary,
          note: curNote,
        },
      ]);
    }
  }, [resetActiveForm]);

  const pinTokenIfNeeded = () => {
    if (draftBaseToken === null && token !== null) {
      setDraftBaseToken(token);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      onDirtyChangeRef.current?.(false);
      onBusyChangeRef.current?.(false);
    };
  }, []);

  // Keep dirty independent of token so transient GET failures never drop close-confirmation protection.
  const activeFormDirty = contactId !== '' || note.trim() !== '' || isPrimary || role !== 'influencer';
  const dirty = activeFormDirty || preservedDrafts.length > 0;

  useEffect(() => {
    if (!activeFormDirty && draftBaseToken !== null) {
      setDraftBaseToken(null);
    }
  }, [activeFormDirty, draftBaseToken]);

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  // Keep draft consistent with live contact candidates when candidates are known-valid.
  useEffect(() => {
    if (contactsUnavailable) return;
    setPreservedDrafts((prev) => {
      if (prev.length === 0) return prev;
      const next: PreservedDraft[] = [];
      let changed = false;
      for (const d of prev) {
        const live = contacts.find((c) => c.id === d.contactId && !c.anonymized);
        if (!live) {
          changed = true;
          continue;
        }
        if (live.name !== d.contactName) {
          changed = true;
          next.push({ ...d, contactName: live.name });
        } else {
          next.push(d);
        }
      }
      return changed ? next : prev;
    });
    if (!contactId) return;
    const live = contacts.find((c) => c.id === contactId && !c.anonymized);
    if (!live) {
      resetActiveForm();
    } else if (roles.some((r) => r.contactId === contactId)) {
      preserveRegisteredDraft(contactId);
    }
  }, [contacts, contactsUnavailable, roles, contactId, resetActiveForm, preserveRegisteredDraft]);

  const load = useCallback(async (opts?: { keepError?: boolean }) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    const tick = allocateTickRef.current?.() ?? 0;
    setLoading(true);
    try {
      const r = await api<{ items: DealContactRole[]; contactRolesToken?: string }>('GET', `/deals/${dealId}/contacts`, undefined, controller.signal);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const hasToken = typeof r.contactRolesToken === 'string' && r.contactRolesToken.length > 0;
      const freshToken = hasToken ? r.contactRolesToken! : null;
      setRoles(r.items);
      setToken(freshToken);
      setRolesInvalidated(false);
      setLoadErrorRetryable(false);
      if (pendingConflictRef.current) {
        pendingConflictRef.current = false;
        setDraftBaseToken(freshToken);
      }
      const selected = contactIdRef.current;
      if (!hasToken) {
        clearDraft();
      } else if (!contactsUnavailableRef.current && selected) {
        const live = contactsRef.current.find((c) => c.id === selected && !c.anonymized);
        if (!live) {
          resetActiveForm();
        } else if (r.items.some((item) => item.contactId === selected)) {
          preserveRegisteredDraft(selected);
        }
      }
      if (!opts?.keepError) setError('');
      setLoading(false);
      const roleSig = `canEdit:${hasToken ? 1 : 0}\n` + [...r.items]
        .sort((a, b) => a.contactId.localeCompare(b.contactId))
        .map((item) => JSON.stringify([
          item.contactId,
          item.contactName,
          item.contactTitle === undefined ? null : item.contactTitle,
          item.contactDepartment === undefined ? null : item.contactDepartment,
          item.contactEmail === undefined ? null : item.contactEmail,
          item.role,
          Boolean(item.isPrimary),
          item.note ?? '',
        ]))
        .join('\n');
      const roleContacts: RoleContactSnapshot[] = r.items.map((item) => ({
        id: item.contactId,
        name: item.contactName,
        ...(typeof item.contactTitle === 'string' ? { title: item.contactTitle } : {}),
        ...(typeof item.contactDepartment === 'string' ? { department: item.contactDepartment } : {}),
        ...(typeof item.contactEmail === 'string' ? { email: item.contactEmail } : {}),
      }));
      onLoadSuccessRef.current?.(r.items.map((item) => item.contactId), tick, roleSig, roleContacts);
    } catch (e) {
      if (isAbortError(e) || !mountedRef.current || seq !== loadSeqRef.current) return;
      const isAccessLost = e instanceof ApiError && (e.status === 403 || e.status === 404);
      onLoadErrorRef.current?.(isAccessLost);
      // Clear displayed roles and token on ANY load error so stale/anonymized data never remains visible.
      setRoles([]);
      setToken(null);
      setRolesInvalidated(true);
      if (isAccessLost) {
        clearDraft();
        setLoadErrorRetryable(false);
        onVisibilityInvalidatedRef.current?.('access_lost');
      } else {
        setLoadErrorRetryable(true);
      }
      setError((e as Error).message);
      setLoading(false);
    }
  }, [dealId, clearDraft, resetActiveForm, preserveRegisteredDraft]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    if (invalidationRev === prevInvalidationRevRef.current) return;
    prevInvalidationRevRef.current = invalidationRev;
    setRolesInvalidated(true);
    setToken(null);
    void load();
  }, [invalidationRev, load]);

  const add = async () => {
    const submitToken = draftBaseToken ?? token;
    if (rolesSyncBlocked || !contactId || !submitToken || busy || loading || contactsUnavailable) return;
    if (!contacts.some((c) => c.id === contactId && !c.anonymized)) {
      resetActiveForm();
      return;
    }
    setBusy(true); setError('');
    let writeOk = false;
    let shouldReload = false;
    try {
      await api('POST', `/deals/${dealId}/contacts`, {
        contactId,
        role,
        isPrimary,
        note: note.trim(),
        contactRolesToken: submitToken,
      });
      writeOk = true;
      shouldReload = true;
      pendingConflictRef.current = false;
      if (!mountedRef.current) return;
      resetActiveForm();
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          pendingConflictRef.current = true;
          setError('ほかの人が先に更新しました。最新の一覧を確認してからもう一度お試しください。');
          shouldReload = true;
        } else if (e.code === 'CONTACT_ROLE_EXISTS') {
          pendingConflictRef.current = true;
          setError('この担当者は登録済みです。');
          shouldReload = true;
        } else if (e.code === 'LOCK_CONFLICT') {
          setError('ほかの処理と重なりました。もう一度お試しください。');
        } else {
          setError(e.message);
        }
      } else if (
        e instanceof ApiError
        && (e.status === 403 || e.status === 404 || (e.status === 422 && e.code === 'CONTACT_ANONYMIZED'))
      ) {
        pendingConflictRef.current = false;
        if (e.status === 422 || e.status === 404) {
          const targetId = contactId;
          resetActiveForm();
          setPreservedDrafts((prev) => prev.filter((d) => d.contactId !== targetId));
        } else {
          clearDraft();
        }
        setRoles([]);
        setToken(null);
        setRolesInvalidated(true);
        setError(e.message);
        onVisibilityInvalidatedRef.current?.(e.status === 422 ? 'data_changed' : 'access_lost');
        shouldReload = true;
      } else {
        setError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (writeOk) onWillReloadAfterWriteRef.current?.();
    if (shouldReload) await load({ keepError: !writeOk });
    if (writeOk && mountedRef.current) onChanged();
  };

  const remove = async (cid: string) => {
    if (rolesSyncBlocked || !token || busy || loading) return;
    setBusy(true); setError('');
    let writeOk = false;
    let shouldReload = false;
    try {
      await api('DELETE', `/deals/${dealId}/contacts/${cid}`, { contactRolesToken: token });
      writeOk = true;
      shouldReload = true;
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          setError('ほかの人が先に更新しました。最新の一覧を確認してからもう一度お試しください。');
          shouldReload = true;
        } else if (e.code === 'LOCK_CONFLICT') {
          setError('ほかの処理と重なりました。もう一度お試しください。');
        } else {
          setError(e.message);
        }
      } else if (
        e instanceof ApiError
        && (e.status === 403 || e.status === 404 || (e.status === 422 && e.code === 'CONTACT_ANONYMIZED'))
      ) {
        setRoles([]);
        setToken(null);
        setRolesInvalidated(true);
        setError(e.message);
        onVisibilityInvalidatedRef.current?.(e.status === 422 ? 'data_changed' : 'access_lost');
        shouldReload = true;
      } else {
        setError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
    if (!mountedRef.current) return;
    if (writeOk) onWillReloadAfterWriteRef.current?.();
    if (shouldReload) await load({ keepError: !writeOk });
    if (writeOk && mountedRef.current) onChanged();
  };

  const effectiveRolesInvalidated = rolesInvalidated || rolesSyncBlocked;
  const visibleRoles = effectiveRolesInvalidated ? [] : roles;
  const availableContacts = contactsUnavailable
    ? []
    : contacts.filter((c) => !c.anonymized && !visibleRoles.some((r) => r.contactId === c.id));

  return (
    <div className="mt-4 rounded-fu-md border border-fu-line p-3">
      <h3 className="flex items-center gap-1.5 text-sm font-medium"><UsersRound className="size-4" />関係者ロール（Buying Committee）</h3>
      {rolesSyncState === 'reconciling' && (
        <p role="status" className="mt-2 rounded-fu-md bg-fu-sunken px-2.5 py-1.5 text-xs text-fu-muted">関係者情報と人脈マップの内容を照合しています…</p>
      )}
      {rolesSyncState === 'blocked' && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-warning-soft px-2.5 py-1.5 text-xs text-fu-warning-text">
          <span className="flex-1">関係者情報と人脈マップの内容が一致しないため、表示と編集を一時停止しています。再試行して最新状態を確認してください。</span>
          {onRetryRolesSync && <Button size="sm" onClick={onRetryRolesSync}>再試行</Button>}
        </div>
      )}
      {error && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-negative-soft px-2.5 py-1.5 text-xs text-fu-negative-text">
          <span className="flex-1">{error}</span>
          {loadErrorRetryable && <Button size="sm" onClick={() => void load()}>再試行</Button>}
        </div>
      )}
      {contactsError && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-warning-soft px-2.5 py-1.5 text-xs text-fu-warning-text">
          <span className="flex-1">{contactsError}</span>
          {onRetryContacts && <Button size="sm" onClick={onRetryContacts}>再試行</Button>}
        </div>
      )}
      {visibleRoles.length === 0 ? (
        !loading && !effectiveRolesInvalidated && !error && <p className="mt-2 text-xs text-fu-muted">登録済みの関係者はありません。</p>
      ) : (
        <ul className="mt-2 divide-y divide-fu-line">
          {visibleRoles.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
              <div className="min-w-0">
                <span className="font-medium text-fu-ink">{r.contactName}</span>
                {r.contactTitle && <span className="ml-1 text-fu-muted">({r.contactTitle})</span>}
                <Badge tone={r.role === 'decision_maker' ? 'red' : r.role === 'champion' ? 'green' : 'blue'}>{ROLE_LABELS[r.role]}</Badge>
                {r.isPrimary && <Badge tone="yellow">主担当</Badge>}
                {r.note && <p className="mt-0.5 text-fu-muted">{r.note}</p>}
              </div>
              {!rolesSyncBlocked && token !== null && <Button size="sm" disabled={busy || loading} onClick={() => void remove(r.contactId)}>外す</Button>}
            </li>
          ))}
        </ul>
      )}
      {!effectiveRolesInvalidated && !contactsUnavailable && preservedDrafts.length > 0 && (
        <div className="mt-2 space-y-2">
          {preservedDrafts.map((draft) => (
            <div key={draft.contactId} className="rounded-fu-md border border-fu-line bg-fu-sunken px-2.5 py-2 text-xs text-fu-body">
              <p className="font-medium text-fu-ink">登録済みのため保持した下書き（{draft.contactName}）</p>
              <p className="mt-0.5 text-fu-muted">
                役割: {ROLE_LABELS[draft.role]}
                {draft.isPrimary ? ' / 主担当' : ''}
                {draft.note ? ` / メモ: ${draft.note}` : ''}
              </p>
              <div className="mt-1.5 flex justify-end">
                <Button size="sm" onClick={() => setPreservedDrafts((prev) => prev.filter((d) => d.contactId !== draft.contactId))}>下書きを破棄</Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {!rolesSyncBlocked && token !== null && availableContacts.length > 0 && (
        <fieldset disabled={busy || loading || contactsUnavailable} className="contents">
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-fu-line pt-2.5 text-xs">
            <select aria-label="関係者を選択" value={contactId} onChange={(e) => { pinTokenIfNeeded(); setContactId(e.target.value); }} className={selectClass}>
              <option value="">担当者を選択…</option>
              {availableContacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? ` (${c.title})` : ''}</option>)}
            </select>
            <select aria-label="役割を選択" value={role} onChange={(e) => { pinTokenIfNeeded(); setRole(e.target.value as DealContactRole['role']); }} className={selectClass}>
              {(Object.keys(ROLE_LABELS) as DealContactRole['role'][]).map((k) => <option key={k} value={k}>{ROLE_LABELS[k]}</option>)}
            </select>
            <label className="flex items-center gap-1"><input type="checkbox" checked={isPrimary} onChange={(e) => { pinTokenIfNeeded(); setIsPrimary(e.target.checked); }} />主担当</label>
            <input value={note} maxLength={500} onChange={(e) => { pinTokenIfNeeded(); setNote(e.target.value); }} placeholder="補足メモ" className={inputClass + ' w-36'} />
            <Button size="sm" variant="primary" disabled={busy || loading || !contactId} onClick={() => void add()}>登録</Button>
          </div>
        </fieldset>
      )}
    </div>
  );
}
