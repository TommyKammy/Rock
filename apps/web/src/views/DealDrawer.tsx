import { FileText, Mail, Phone, StickyNote, Users } from 'lucide-react';
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, type DealDetail, type Me, type Stage, api } from '@/lib/api';
import { STAGES, money, stageLabel, when } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Button, CloseButton, Field, Modal, Segments, formOk, inputClass } from '@/ui/kit';
import { TimelineFeed } from '@/ui/TimelineFeed';
import { DocumentsDialog } from '@/ui/DocumentsDialog';
import { SendEmailModal } from '@/ui/SendEmailModal';
import { CustomFields, type CustomDef, customFromForm } from '@/ui/CustomFields';
import { NobitaTextInput } from '@/ui/NobitaField';
import { ProposalPanel } from '@/ui/ProposalPanel';
import { AgentDraftPanel } from '@/ui/AgentDraftPanel';
import { DealSummaryPanel } from '@/ui/DealSummaryPanel';
import { ContactRolesPanel, type RoleContactSnapshot } from '@/ui/ContactRolesPanel';
import { DealTeamPanel } from '@/ui/DealTeamPanel';
import { AttachmentsPanel } from '@/ui/AttachmentsPanel';
import { DrawerTabPanel, DrawerTabs } from '@/ui/DrawerTabs';
import { RelationMapPanel } from '@/ui/RelationMapPanel';
import type { PipelineConfig } from '@/views/PipelineSettingsPanel';
import { changedCustomValues } from '@/lib/proposalUi';

const NOTE = { note: ['メモ', StickyNote], call: ['電話', Phone], meeting: ['訪問', Users], email: ['メール', Mail] } as const;
type ContactRow = { id: string; name: string; title?: string; department?: string; email?: string; phone?: string; anonymized?: boolean };
type ChecklistItemState = { id: string; label: string; required: boolean; checked: boolean; checkedBy: string | null; checkedAt: string | null };
type ChecklistResponse = { dealId: string; stage: Stage; stageLabel: string; pipelineId: string | null; items: ChecklistItemState[]; completedCount: number; totalCount: number };

export function DealDrawer({ id, me, onClose, changed, say }: { id: string; me: Me; onClose: () => void; changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const [deal, setDeal] = useState<DealDetail>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  // Snapshot the form was rendered from. Server refreshes caused by adding a note must not silently move the optimistic-lock version under unsaved edits.
  const [base, setBase] = useState<DealDetail>(); const [commentDraft, setCommentDraft] = useState(false);
  const [fresh, setFresh] = useState(0); // a new key resets the form after a save or a reload
  const [kind, setKind] = useState<keyof typeof NOTE>('note'); const [note, setNote] = useState('');
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  const [contactsInvalidated, setContactsInvalidated] = useState(false);
  const [contactsFailed, setContactsFailed] = useState(false);
  const [primaryContactId, setPrimaryContactId] = useState<string>('');
  const [feedRev, setFeedRev] = useState(0);
  const [showDocs, setShowDocs] = useState(false);
  const [initialDocId, setInitialDocId] = useState<string | null>(null);
  const [strictInitialDoc, setStrictInitialDoc] = useState(false);
  const [showSendEmail, setShowSendEmail] = useState(false);
  const [proposalDirty, setProposalDirty] = useState(false); // N12: unsaved paste text / human-revision editor / apply confirmation
  const [agentDraftDirty, setAgentDraftDirty] = useState(false);
  const [, bumpFormDirty] = useState(0); // H4: re-render so the apply button reflects unsaved form values on every input
  const [defs, setDefs] = useState<CustomDef[] | null>(null);
  const [defsFailed, setDefsFailed] = useState(false);
  const [auxReady, setAuxReady] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const [knownRoleContactIds, setKnownRoleContactIds] = useState<string[]>([]);
  const [parentDirty, setParentDirty] = useState(false);
  const [proposalApplying, setProposalApplying] = useState(false);
  const [agentDraftApplying, setAgentDraftApplying] = useState(false);
  const [mapDirty, setMapDirty] = useState(false);
  const [mapBusy, setMapBusy] = useState(false);
  const [rolesDirty, setRolesDirty] = useState(false);
  const [rolesBusy, setRolesBusy] = useState(false);
  const [mapInvalidationRev, setMapInvalidationRev] = useState(0);
  const [rolesInvalidationRev, setRolesInvalidationRev] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [rolesSyncState, setRolesSyncState] = useState<'ok' | 'reconciling' | 'blocked'>('ok');
  const [verifyError, setVerifyError] = useState('');
  const rolesSyncStateRef = useRef(rolesSyncState);
  rolesSyncStateRef.current = rolesSyncState;
  const updateRolesSyncState = (next: 'ok' | 'reconciling' | 'blocked') => {
    rolesSyncStateRef.current = next;
    setRolesSyncState(next);
  };
  const loadSeqRef = useRef(0);
  const dealEpochRef = useRef(0);
  const verifyInFlightRef = useRef(false);
  const verifyPendingRef = useRef(false);
  const dealAccessLostRef = useRef(false);
  const accessCheckSeqRef = useRef(0);
  const mapAccessLostRef = useRef(false);
  const rolesAccessLostRef = useRef(false);
  const contactsAccessLostRef = useRef(false);
  const contactsRef = useRef<ContactRow[]>(contacts);
  contactsRef.current = contacts;
  const lastValidContactsRef = useRef<ContactRow[]>([]);
  const hasLoadedValidContactsRef = useRef(false);
  const pendingLossBaselineRef = useRef<string[] | null>(null);
  const syncClockRef = useRef(0);
  const minValidSyncTickRef = useRef(0);
  const latestMapSnapshotRef = useRef<{ tick: number; roleSig: string } | null>(null);
  const latestRolesSnapshotRef = useRef<{ tick: number; roleSig: string } | null>(null);
  const reconcileAttemptedSigRef = useRef<string | null>(null);
  const reconcileCountRef = useRef(0);
  const notifiedRolesContactDriftSigRef = useRef('');
  const prevRoleContactIdsRef = useRef<Set<string> | null>(null);
  const allocateSyncTick = () => ++syncClockRef.current;
  const invalidateSnapshotsForWrite = () => {
    minValidSyncTickRef.current = syncClockRef.current;
    reconcileAttemptedSigRef.current = null;
    reconcileCountRef.current = 0;
    latestMapSnapshotRef.current = null;
    latestRolesSnapshotRef.current = null;
  };
  const invalidateRolesPanel = () => {
    latestRolesSnapshotRef.current = null;
    setRolesInvalidationRev((x) => x + 1);
  };
  const invalidateMapPanel = () => {
    latestMapSnapshotRef.current = null;
    setMapInvalidationRev((x) => x + 1);
  };
  const retryCrossPanelSync = () => {
    updateRolesSyncState('reconciling');
    reconcileAttemptedSigRef.current = null;
    reconcileCountRef.current = 0;
    mapAccessLostRef.current = false;
    rolesAccessLostRef.current = false;
    invalidateRolesPanel();
    invalidateMapPanel();
  };
  const reconcileCrossPanelRoles = () => {
    const rSnap = latestRolesSnapshotRef.current;
    const mSnap = latestMapSnapshotRef.current;
    if (!rSnap || !mSnap) return;
    if (rSnap.roleSig === mSnap.roleSig) {
      reconcileAttemptedSigRef.current = null;
      reconcileCountRef.current = 0;
      updateRolesSyncState('ok');
      return;
    }
    const sig = `${rSnap.roleSig}\0${mSnap.roleSig}`;
    if (reconcileAttemptedSigRef.current === sig || reconcileCountRef.current >= 2) {
      updateRolesSyncState('blocked');
      return;
    }
    reconcileAttemptedSigRef.current = sig;
    reconcileCountRef.current += 1;
    updateRolesSyncState('reconciling');
    if (!rolesAccessLostRef.current) invalidateRolesPanel();
    if (!mapAccessLostRef.current) invalidateMapPanel();
  };
  const syncContactsFromRoleSnapshots = (roleContacts: RoleContactSnapshot[]) => {
    const drifts: string[] = [];
    const nextRoleIds = new Set<string>(roleContacts.map((rc) => rc.id));
    if (prevRoleContactIdsRef.current !== null) {
      for (const prevId of prevRoleContactIdsRef.current) {
        if (!nextRoleIds.has(prevId) && contactsRef.current.some((c) => c.id === prevId && !c.anonymized)) {
          drifts.push(`${prevId}:missing`);
        }
      }
    }
    prevRoleContactIdsRef.current = nextRoleIds;
    for (const rc of roleContacts) {
      const parent = contactsRef.current.find((c) => c.id === rc.id);
      if (!parent) continue;
      if ((parent.name ?? '').trim() !== (rc.name ?? '').trim()) {
        drifts.push(`${rc.id}:name:${rc.name}`);
      }
      const checkOpt = (key: 'email' | 'title' | 'department', pRaw: string | undefined, rRaw: string | undefined) => {
        const norm = (v: string | undefined) => (typeof v === 'string' ? (key === 'email' ? v.trim().toLowerCase() : v.trim()) : undefined);
        const pVal = norm(pRaw);
        const rVal = norm(rRaw);
        if (rVal === undefined) {
          if (pVal !== undefined && pVal !== '') drifts.push(`${rc.id}:${key}:__omitted__`);
        } else if (pVal === undefined) {
          if (rVal !== '') drifts.push(`${rc.id}:${key}:${rVal}`);
        } else if (pVal !== rVal) {
          drifts.push(`${rc.id}:${key}:${rVal}`);
        }
      };
      checkOpt('email', parent.email, rc.email);
      checkOpt('title', parent.title, rc.title);
      checkOpt('department', parent.department, rc.department);
    }
    const driftSig = drifts.sort().join(',');
    if (driftSig !== '' && driftSig !== notifiedRolesContactDriftSigRef.current) {
      notifiedRolesContactDriftSigRef.current = driftSig;
      invalidateContactsAndRefresh();
    } else if (driftSig === '') {
      notifiedRolesContactDriftSigRef.current = '';
    }
  };
  const applyingAny = proposalApplying || agentDraftApplying;
  const busyAny = applyingAny || mapBusy || rolesBusy || reloading;
  const timelineSectionRef = useRef<HTMLHeadingElement>(null);
  const [focusTimelineEvent, setFocusTimelineEvent] = useState<{ id: string; nonce: number } | null>(null);
  // R2-03: clear any previously shown discard prompt once an apply/save starts, and clear stale busy alerts once settled.
  useEffect(() => {
    if (busyAny) setError((cur) => (cur.includes('破棄') ? '' : cur));
  }, [busyAny]);
  useEffect(() => {
    if (!mapBusy) setError((cur) => (cur === '人脈マップを保存しています。完了するまでお待ちください。' ? '' : cur));
  }, [mapBusy]);
  useEffect(() => {
    if (!rolesBusy) setError((cur) => (cur === '関係者を更新しています。完了するまでお待ちください。' ? '' : cur));
  }, [rolesBusy]);
  useEffect(() => {
    if (!proposalApplying) setError((cur) => (cur === '提案を適用しています。完了するまでお待ちください。' ? '' : cur));
  }, [proposalApplying]);
  useEffect(() => {
    if (!agentDraftApplying) setError((cur) => (cur === 'AI下書きを確定しています。完了するまでお待ちください。' ? '' : cur));
  }, [agentDraftApplying]);
  useEffect(() => {
    if (!reloading) setError((cur) => (cur === '商談を読み直しています。完了するまでお待ちください。' ? '' : cur));
  }, [reloading]);
  const [pipeline, setPipeline] = useState<PipelineConfig | null>(null);
  const [checklist, setChecklist] = useState<ChecklistResponse | null>(null);
  const [checklistBusy, setChecklistBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<'detail' | 'map'>('detail');
  const [mapVisited, setMapVisited] = useState(false);
  const [rolesRev, setRolesRev] = useState(0);
  const [mapRev, setMapRev] = useState(0);
  const detailTabId = useId();
  const mapTabId = useId();
  const changeTab = (next: 'detail' | 'map') => {
    setTab(next);
    if (next === 'map') setMapVisited(true);
  };
  const noteSectionRef = useRef<HTMLFormElement>(null);
  const auxSeq = useRef(0);
  const contactsSeq = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  // N1: contacts and custom-field definitions must be in state before the uncontrolled form mounts.
  // Otherwise defaultValue is frozen against a missing option/input and looks like an unsaved edit.
  const hasContactNonDisclosureDrift = (prevRows: ContactRow[], nextRows: ContactRow[]): boolean => {
    if (prevRows.length === 0) return false;
    const nextById = new Map(nextRows.map((c) => [c.id, c]));
    const norm = (key: 'email' | 'title' | 'department' | 'phone', v: string | undefined) => (
      typeof v === 'string' ? (key === 'email' ? v.trim().toLowerCase() : v.trim()) : undefined
    );
    for (const prev of prevRows) {
      const next = nextById.get(prev.id);
      if (!next) return true;
      if (!prev.anonymized && next.anonymized) return true;
      if ((prev.name ?? '').trim() !== (next.name ?? '').trim()) return true;
      for (const key of ['email', 'title', 'department', 'phone'] as const) {
        const pVal = norm(key, prev[key]);
        const nVal = norm(key, next[key]);
        if (nVal === undefined && pVal !== undefined && pVal !== '') return true;
        if (nVal !== undefined && pVal !== undefined && pVal !== nVal) return true;
      }
    }
    return false;
  };
  const commitContactsSuccess = (rows: ContactRow[]): boolean => {
    contactsAccessLostRef.current = false;
    const isFirstValidContacts = !hasLoadedValidContactsRef.current;
    hasLoadedValidContactsRef.current = true;
    const drifted = hasContactNonDisclosureDrift(lastValidContactsRef.current, rows);
    const pendingLoss = pendingLossBaselineRef.current !== null && (() => {
      const baseline = pendingLossBaselineRef.current!;
      const nextVisible = new Set(rows.filter((c) => !c.anonymized).map((c) => c.id));
      return baseline.some((cid) => !nextVisible.has(cid));
    })();
    const panelsAlreadyLoadedBeforeFirstContacts = isFirstValidContacts
      && (latestRolesSnapshotRef.current !== null || latestMapSnapshotRef.current !== null);
    pendingLossBaselineRef.current = null;
    lastValidContactsRef.current = rows;
    setContacts(rows);
    setContactsFailed(false);
    setContactsInvalidated(false);
    if (drifted || pendingLoss || panelsAlreadyLoadedBeforeFirstContacts) {
      if (!rolesAccessLostRef.current) invalidateRolesPanel();
      if (!mapAccessLostRef.current) invalidateMapPanel();
      return true;
    }
    return false;
  };
  const fetchAux = async (d: DealDetail) => {
    const ticket = ++auxSeq.current;
    const contactsTicket = ++contactsSeq.current;
    const epoch = dealEpochRef.current;
    let earlyContactDriftHandled = false;
    const contactsPromise = api<ContactRow[]>('GET', `/contacts?accountId=${d.account_id}`).then(
      (rows) => {
        if (epoch === dealEpochRef.current && !dealAccessLostRef.current && contactsTicket === contactsSeq.current) {
          if (hasContactNonDisclosureDrift(lastValidContactsRef.current, rows)) {
            earlyContactDriftHandled = commitContactsSuccess(rows);
          }
        }
        return rows;
      },
      (err) => {
        if (epoch === dealEpochRef.current && !dealAccessLostRef.current && contactsTicket === contactsSeq.current) {
          setContacts([]);
          setContactsFailed(true);
          setContactsInvalidated(false);
          if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
            handleContactsAccessLost();
          }
        }
        throw err;
      },
    );
    const [contactsResult, defsResult] = await Promise.allSettled([
      contactsPromise,
      api<CustomDef[]>('GET', '/custom-fields?objectType=deal'),
    ]);
    if (ticket !== auxSeq.current || epoch !== dealEpochRef.current || dealAccessLostRef.current) return null;
    const contactsFailedNow = contactsResult.status === 'rejected';
    const contactsAccessLostNow = contactsFailedNow
      && contactsResult.reason instanceof ApiError
      && (contactsResult.reason.status === 403 || contactsResult.reason.status === 404);
    const defsFailedNow = defsResult.status === 'rejected';
    return {
      contactsTicket,
      contacts: contactsResult.status === 'fulfilled' ? contactsResult.value : [],
      contactsFailed: contactsFailedNow,
      contactsAccessLost: contactsAccessLostNow,
      earlyContactDriftHandled,
      defs: defsResult.status === 'fulfilled' ? defsResult.value : [],
      defsFailed: defsFailedNow,
    };
  };
  const handleContactsAccessLost = () => {
    const alreadyLost = contactsAccessLostRef.current;
    contactsAccessLostRef.current = true;
    pendingLossBaselineRef.current = null;
    if (!alreadyLost) {
      verifyDealAccess();
      if (!rolesAccessLostRef.current) invalidateRolesPanel();
      if (!mapAccessLostRef.current) invalidateMapPanel();
    }
  };
  const applyAuxContacts = (aux: NonNullable<Awaited<ReturnType<typeof fetchAux>>>) => {
    if (aux.contactsTicket === contactsSeq.current) {
      if (aux.contactsAccessLost) {
        setContacts(aux.contacts);
        setContactsFailed(aux.contactsFailed);
        setContactsInvalidated(false);
        handleContactsAccessLost();
      } else if (aux.contactsFailed) {
        setContacts(aux.contacts);
        setContactsFailed(true);
        setContactsInvalidated(false);
      } else if (!aux.earlyContactDriftHandled) {
        commitContactsSuccess(aux.contacts);
      }
    }
  };
  const loadAux = async (d: DealDetail) => {
    setAuxReady(false); setDefsFailed(false);
    const aux = await fetchAux(d); if (!aux) return;
    applyAuxContacts(aux); setDefs(aux.defs); setDefsFailed(aux.defsFailed);
    setAuxReady(true);
  };
  const clearDealOnAccessLost = (message: string) => {
    dealEpochRef.current += 1;
    loadSeqRef.current += 1;
    auxSeq.current += 1;
    contactsSeq.current += 1;
    accessCheckSeqRef.current += 1;
    verifyInFlightRef.current = false;
    verifyPendingRef.current = false;
    pendingLossBaselineRef.current = null;
    contactsAccessLostRef.current = false;
    latestMapSnapshotRef.current = null;
    latestRolesSnapshotRef.current = null;
    reconcileAttemptedSigRef.current = null;
    reconcileCountRef.current = 0;
    notifiedRolesContactDriftSigRef.current = '';
    prevRoleContactIdsRef.current = null;
    lastValidContactsRef.current = [];
    hasLoadedValidContactsRef.current = false;
    minValidSyncTickRef.current = 0;
    updateRolesSyncState('ok');
    setVerifyError('');
    dealAccessLostRef.current = true;
    setDeal(undefined);
    setBase(undefined);
    setContacts([]);
    setContactsInvalidated(true);
    setContactsFailed(false);
    setDefs(null);
    setDefsFailed(false);
    setAuxReady(false);
    setPipeline(null);
    setChecklist(null);
    setKnownRoleContactIds([]);
    setShowDocs(false);
    setShowSendEmail(false);
    setMapVisited(false);
    setNote('');
    setCommentDraft(false);
    setProposalDirty(false);
    setAgentDraftDirty(false);
    setProposalApplying(false);
    setAgentDraftApplying(false);
    setMapBusy(false);
    setRolesBusy(false);
    setMapDirty(false);
    setRolesDirty(false);
    setNeedsReload(false);
    setReloading(false);
    setError(message);
  };
  const verifyDealAccess = () => {
    if (dealAccessLostRef.current) return;
    if (verifyInFlightRef.current) {
      verifyPendingRef.current = true;
      return;
    }
    verifyInFlightRef.current = true;
    verifyPendingRef.current = false;
    const checkSeq = ++accessCheckSeqRef.current;
    const epoch = dealEpochRef.current;
    api<DealDetail>('GET', `/deals/${id}`).then(
      () => {
        if (checkSeq === accessCheckSeqRef.current && epoch === dealEpochRef.current && !dealAccessLostRef.current) {
          setVerifyError('');
        }
      },
      (e) => {
        if (checkSeq !== accessCheckSeqRef.current || epoch !== dealEpochRef.current || dealAccessLostRef.current) return;
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
          clearDealOnAccessLost(e.message);
          return;
        }
        setVerifyError((e as Error).message || '商談の閲覧権限を確認できませんでした。');
      },
    ).finally(() => {
      if (checkSeq !== accessCheckSeqRef.current) return;
      verifyInFlightRef.current = false;
      if (verifyPendingRef.current && !dealAccessLostRef.current && epoch === dealEpochRef.current) {
        verifyPendingRef.current = false;
        verifyDealAccess();
      }
    });
  };
  const load = async () => {
    const seq = ++loadSeqRef.current;
    mapAccessLostRef.current = false;
    rolesAccessLostRef.current = false;
    contactsAccessLostRef.current = false;
    reconcileAttemptedSigRef.current = null;
    reconcileCountRef.current = 0;
    notifiedRolesContactDriftSigRef.current = '';
    if (auxReady) setReloading(true);
    try {
      const d = await api<DealDetail>('GET', `/deals/${id}`);
      if (seq !== loadSeqRef.current) return;
      dealAccessLostRef.current = false;
      setVerifyError('');
      pendingLossBaselineRef.current = null;
      if (auxReady) {
        const aux = await fetchAux(d);
        if (!aux || seq !== loadSeqRef.current) return;
        applyAuxContacts(aux); setDefs(aux.defs); setDefsFailed(aux.defsFailed);
        setError(''); setNeedsReload(false); setDeal(d); setBase(d); setPrimaryContactId(d.primary_contact_id ?? ''); setFresh((x) => x + 1);
        if (!aux.contactsAccessLost && !aux.earlyContactDriftHandled) {
          if (rolesSyncStateRef.current !== 'ok') {
            updateRolesSyncState('reconciling');
            reconcileAttemptedSigRef.current = null;
            reconcileCountRef.current = 0;
          }
          latestMapSnapshotRef.current = null;
          latestRolesSnapshotRef.current = null;
          setMapRev((x) => x + 1); setRolesRev((x) => x + 1);
        }
        return;
      }
      setError(''); setNeedsReload(false); setDeal(d); setBase(d); setPrimaryContactId(d.primary_contact_id ?? ''); setFresh((x) => x + 1); void loadAux(d);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        clearDealOnAccessLost(e.message);
        return;
      }
      setError((e as Error).message); setNeedsReload(true);
    } finally {
      if (seq === loadSeqRef.current) setReloading(false);
    }
  };
  const refreshContactsOnly = () => {
    if (!deal) return;
    const ticket = ++contactsSeq.current;
    api<ContactRow[]>('GET', `/contacts?accountId=${deal.account_id}`).then(
      (rows) => {
        if (ticket !== contactsSeq.current) return;
        commitContactsSuccess(rows);
      },
      (e) => {
        if (ticket !== contactsSeq.current) return;
        setContacts([]);
        setContactsFailed(true);
        setContactsInvalidated(false);
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
          handleContactsAccessLost();
        }
      },
    );
  };
  const invalidateContactsAndRefresh = (opts?: { propagateLoss?: boolean }) => {
    if (opts?.propagateLoss && pendingLossBaselineRef.current === null) {
      pendingLossBaselineRef.current = lastValidContactsRef.current.filter((c) => !c.anonymized).map((c) => c.id);
    }
    setContactsInvalidated(true);
    setContactsFailed(false);
    refreshContactsOnly();
  };
  const handleVisibilityInvalidated = (source: 'map' | 'roles' | 'deal', reason: 'access_lost' | 'data_changed') => {
    if (source === 'map' && reason === 'access_lost') {
      const alreadyLost = mapAccessLostRef.current;
      mapAccessLostRef.current = true;
      verifyDealAccess();
      if (!alreadyLost) {
        if (!contactsAccessLostRef.current) invalidateContactsAndRefresh();
        if (!rolesAccessLostRef.current) invalidateRolesPanel();
      }
      return;
    }
    if (source === 'roles' && reason === 'access_lost') {
      const alreadyLost = rolesAccessLostRef.current;
      rolesAccessLostRef.current = true;
      verifyDealAccess();
      if (!alreadyLost) {
        if (!contactsAccessLostRef.current) invalidateContactsAndRefresh();
        if (!mapAccessLostRef.current) invalidateMapPanel();
      }
      return;
    }
    invalidateContactsAndRefresh();
    if (source !== 'roles' && !rolesAccessLostRef.current) invalidateRolesPanel();
    if (source !== 'map' && !mapAccessLostRef.current) invalidateMapPanel();
  };
  useEffect(() => {
    prevRoleContactIdsRef.current = null;
    lastValidContactsRef.current = [];
    hasLoadedValidContactsRef.current = false;
    minValidSyncTickRef.current = 0;
  }, [id]);
  useEffect(() => { void load(); return () => { dealEpochRef.current += 1; auxSeq.current += 1; contactsSeq.current += 1; accessCheckSeqRef.current += 1; verifyPendingRef.current = false; }; }, []);
  useEffect(() => {
    const pid = deal?.pipeline_id;
    if (!pid) { setPipeline(null); return; }
    let alive = true;
    api<{ items: PipelineConfig[] }>('GET', '/pipelines').then(
      (res) => { if (alive) setPipeline((res.items ?? []).find((p) => p.id === pid) ?? null); },
      () => { if (alive) setPipeline(null); },
    );
    return () => { alive = false; };
  }, [deal?.pipeline_id]);
  useEffect(() => {
    if (!deal) { setChecklist(null); return; }
    let alive = true;
    api<ChecklistResponse>('GET', `/deals/${deal.id}/checklist`).then(
      (res) => { if (alive) setChecklist(res); },
      () => { if (alive) setChecklist(null); },
    );
    return () => { alive = false; };
  }, [deal?.id, deal?.stage, fresh]);
  const toggleChecklist = async (item: ChecklistItemState) => {
    if (!deal || !checklist || checklistBusy) return;
    setChecklistBusy(item.id);
    setError('');
    try {
      const updated = await api<ChecklistItemState>('PUT', `/deals/${deal.id}/checklist/${item.id}`, { checked: !item.checked, stage: checklist.stage });
      setChecklist((cur) => {
        if (!cur || cur.stage !== checklist.stage) return cur;
        const items = cur.items.map((x) => (x.id === updated.id ? { ...x, checked: updated.checked, checkedBy: updated.checkedBy, checkedAt: updated.checkedAt } : x));
        return { ...cur, items, completedCount: items.filter((x) => x.checked).length, totalCount: items.length };
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecklistBusy(null);
    }
  };
  const jumpQuickNote = (nextKind: keyof typeof NOTE) => {
    setKind(nextKind);
    noteSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const stageOptions = pipeline && pipeline.stages.length > 0
    ? [...pipeline.stages].sort((a, b) => a.sort - b.sort).map((s) => ({ id: s.key, label: s.label }))
    : STAGES;
  const stageLabelOf = (s: string) => stageOptions.find((o) => o.id === s)?.label ?? stageLabel(s);
  const activeContacts = contacts.filter((c) => !c.anonymized);
  const visibleContacts = contactsInvalidated || contactsFailed ? [] : activeContacts;
  const auxError = contactsFailed && defsFailed
    ? '連絡先とカスタム項目を読み込めませんでした。'
    : contactsFailed
      ? '連絡先を読み込めませんでした。'
      : defsFailed
        ? 'カスタム項目を読み込めませんでした。'
        : '';

  useEffect(() => {
    if (!contactsInvalidated && !contactsFailed && auxReady && base && primaryContactId
      && primaryContactId !== (base.primary_contact_id ?? '')
      && !activeContacts.some((c) => c.id === primaryContactId)) {
      setPrimaryContactId(base.primary_contact_id ?? '');
    }
  }, [contactsInvalidated, contactsFailed, auxReady, base, primaryContactId, activeContacts]);

  const canUpdateField = (f: string) => !me.dealUpdateFields || me.dealUpdateFields.includes(f);
  const edits = () => {
    const f = form.current; if (!f || !deal || !base) return {};
    if (f.querySelector('fieldset')?.disabled) return {};
    const v = new FormData(f); const out: Record<string, unknown> = {};
    const put = (k: string, now: unknown, was: unknown) => { if (now !== was) out[k] = now; };
    put('name', String(v.get('name')).trim(), base.name); put('amount', Math.round(Number(v.get('amount')) * 10_000), base.amount);
    put('closeDate', v.get('closeDate'), base.close_date);
    if (canUpdateField('next_step') && v.has('nextStep')) put('nextStep', String(v.get('nextStep')).trim(), base.next_step);
    put('nextStepDueDate', (v.get('nextStepDueDate') || null), base.next_step_due_date);
    if (canUpdateField('lost_reason') && v.has('lostReason')) put('lostReason', String(v.get('lostReason') ?? '').trim(), base.lost_reason);
    if (canUpdateField('primary_contact_id') && v.has('primaryContactId')) put('primaryContactId', (primaryContactId || null), base.primary_contact_id ?? null);
    if (canUpdateField('management_note') && base.management_note !== undefined && v.has('managementNote')) put('managementNote', String(v.get('managementNote') ?? '').trim(), base.management_note);
    if (v.get('ownerId')) put('ownerId', v.get('ownerId'), base.owner_id);
    const custom = customFromForm(defs, v);
    if (custom !== undefined) {
      // Q2: send only changed custom keys so a retired select value already stored on the deal survives a partial update.
      const changed = changedCustomValues(defs, base.custom, custom);
      if (changed !== undefined) out.custom = changed;
    }
    return out;
  };
  // H4: the parent's unsaved predicate is also evaluated at apply click time (the DOM can change between renders).
  // Q3b: a disabled fieldset omits its controls from FormData, so do not treat an in-flight apply as unsaved edits.
  const parentFormDirty = () => {
    if (applyingAny) return false;
    return Object.keys(edits()).length > 0 || note.trim() !== '' || commentDraft;
  };
  const unsaved = () => parentFormDirty() || proposalDirty || agentDraftDirty || mapDirty || rolesDirty;
  // N1: never read the DOM during render. Measure after commit (and after onInput-driven re-renders) instead.
  useLayoutEffect(() => {
    const next = applyingAny ? false : (Object.keys(edits()).length > 0 || note.trim() !== '' || commentDraft);
    setParentDirty((prev) => (prev === next ? prev : next));
  });
  // H3: after a successful proposal apply, refresh the deal, version, form baseline, history and board.
  const reloadAfterProposalApply = async (): Promise<boolean> => {
    const epoch = dealEpochRef.current;
    const seq = ++loadSeqRef.current;
    if (auxReady) setReloading(true);
    try {
      const d = await api<DealDetail>('GET', `/deals/${id}`);
      if (epoch !== dealEpochRef.current || dealAccessLostRef.current || seq !== loadSeqRef.current) return false;
      // Q1: keep the drawer body (and therefore the proposal panel with its success/conflict notice) mounted.
      // Fetch contacts/defs first, then commit all new values together while auxReady stays true; the form remounts via key={fresh}.
      contactsAccessLostRef.current = false;
      reconcileAttemptedSigRef.current = null;
      reconcileCountRef.current = 0;
      notifiedRolesContactDriftSigRef.current = '';
      const aux = await fetchAux(d);
      if (!aux || epoch !== dealEpochRef.current || dealAccessLostRef.current || seq !== loadSeqRef.current) return false;
      applyAuxContacts(aux); setDefs(aux.defs); setDefsFailed(aux.defsFailed);
      setDeal(d); setBase(d); setPrimaryContactId(d.primary_contact_id ?? ''); setFresh((x) => x + 1); setFeedRev((x) => x + 1);
      if (!aux.contactsAccessLost && !aux.earlyContactDriftHandled) {
        if (rolesSyncStateRef.current !== 'ok') {
          updateRolesSyncState('reconciling');
          reconcileAttemptedSigRef.current = null;
          reconcileCountRef.current = 0;
        }
        latestMapSnapshotRef.current = null;
        latestRolesSnapshotRef.current = null;
        setMapRev((x) => x + 1); setRolesRev((x) => x + 1);
      }
      changed();
      setError(''); setNeedsReload(false);
      return true;
    } catch (e) {
      if (epoch !== dealEpochRef.current || dealAccessLostRef.current) return false;
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        clearDealOnAccessLost(e.message);
        return false;
      }
      setError((e as Error).message); setNeedsReload(true);
      return false;
    } finally {
      if (seq === loadSeqRef.current) setReloading(false);
    }
  };
  const canClose = () => {
    if (proposalApplying) { setError('提案を適用しています。完了するまでお待ちください。'); return false; }
    if (agentDraftApplying) { setError('AI下書きを確定しています。完了するまでお待ちください。'); return false; }
    if (mapBusy) { setError('人脈マップを保存しています。完了するまでお待ちください。'); return false; }
    if (rolesBusy) { setError('関係者を更新しています。完了するまでお待ちください。'); return false; }
    if (reloading) { setError('商談を読み直しています。完了するまでお待ちください。'); return false; }
    if (!unsaved()) return true; setError('保存していない内容があります。保存するか、「破棄して閉じる」を押してください。'); return false;
  };
  const run = async (fn: () => Promise<DealDetail>, done: string, syncMode: 'full' | 'stage' | 'none' = 'full', opts?: { hasPrimaryContactEdit?: boolean }) => {
    const epoch = dealEpochRef.current;
    setBusy(true); setError('');
    try {
      const d = await fn();
      if (epoch !== dealEpochRef.current || dealAccessLostRef.current) return false;
      setDeal(d);
      if (syncMode === 'full') {
        setBase(d);
        setPrimaryContactId(d.primary_contact_id ?? '');
        setMapRev((x) => x + 1);
      } else if (syncMode === 'stage') {
        setBase((cur) => (cur ? { ...cur, version: d.version, stage: d.stage, lost_reason: d.lost_reason } : d));
        setMapRev((x) => x + 1);
      }
      changed(); setFeedRev((x) => x + 1); say(done); return true;
    }
    catch (e) {
      if (epoch !== dealEpochRef.current || dealAccessLostRef.current) return false;
      const apiErr = e as ApiError;
      if (apiErr.status === 403 || apiErr.status === 404) {
        verifyDealAccess();
      } else if (apiErr.status === 422 && apiErr.code === 'CONTACT_ANONYMIZED') {
        if (base && primaryContactId !== (base.primary_contact_id ?? '')) {
          setPrimaryContactId(base.primary_contact_id ?? '');
        }
        handleVisibilityInvalidated('deal', 'data_changed');
      } else if (apiErr.status === 422 && opts?.hasPrimaryContactEdit) {
        invalidateContactsAndRefresh({ propagateLoss: true });
      }
      setError(apiErr.message + (apiErr.status === 409 && apiErr.code !== 'LOCK_CONFLICT' ? '（「読み直す」を押すと、入力中の内容は消えます）' : ''));
      return false;
    }
    finally { setBusy(false); }
  };
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (!deal || !base || !formOk(e.currentTarget)) return;
    if (applyingAny || agentDraftDirty) { setError('AI下書きの修正または確定確認を完了してから商談を更新してください。'); return; }
    const b = edits(); if (!Object.keys(b).length) { say('変更はありません。'); return; }
    if (await run(() => api('PATCH', `/deals/${id}`, { version: base.version, ...b }), '保存しました。', 'full', { hasPrimaryContactEdit: 'primaryContactId' in b })) setFresh((x) => x + 1);
  };
  const setStage = (stage: Stage) => {
    if (!deal || stage === deal.stage) return;
    if (applyingAny || agentDraftDirty) { setError('AI下書きの修正または確定確認を完了してから商談を更新してください。'); return; }
    const targetVersion = (base ?? deal).version;
    const baseLostReason = (base ?? deal).lost_reason;
    if (stage === 'lost') {
      const typed = form.current ? String(new FormData(form.current).get('lostReason') ?? '').trim() : '';
      if (!typed && !baseLostReason) { setError('失注にするときは、フォームの「失注理由」を入力してから「失注」を押してください。'); return; }
      const lostReason = typed || baseLostReason;
      void run(() => api('PATCH', `/deals/${id}`, { version: targetVersion, stage, ...(lostReason ? { lostReason } : {}) }), '失注に移しました。', 'stage');
      return;
    }
    void run(() => api('PATCH', `/deals/${id}`, { version: targetVersion, stage }), `${stageOptions.find((s) => s.id === stage)?.label ?? stageLabel(stage)}に移しました。`, 'stage');
  };
  // A note does not bump the deal version and may return a copy containing someone else's edits. Keep the form baseline untouched.
  const addNote = async (e: FormEvent) => { e.preventDefault(); if (!note.trim()) return; if (await run(() => api('POST', `/deals/${id}/notes`, { kind, body: note }), '記録しました。', 'none')) setNote(''); };

  return (
    <>
    <Modal drawer label={deal ? `商談 ${deal.name}` : '商談'} onClose={onClose} canClose={canClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">{deal?.account_name ?? ' '}</p><h2 className="text-lg leading-6 font-medium tracking-[-0.02em]">{deal?.name ?? (error ? '商談を表示できません' : '読み込んでいます…')}</h2>
            {deal && <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-fu-body"><Avatar id={deal.owner_id} name={deal.owner_name} />{deal.owner_name}<span className="font-medium text-fu-ink">{money(deal.amount)}</span>{pipeline && <Badge tone="plain">{pipeline.name}</Badge>}{deal.is_stalled && <Badge tone="red">{deal.quiet_days}日顧客接点なし</Badge>}{deal.is_overdue && <Badge tone="yellow">完了予定日を超過</Badge>}{deal.is_next_step_overdue && <Badge tone="yellow">次の一手の期限超過</Badge>}<span className="text-xs text-fu-muted">最終顧客接点: {deal.last_contact_at ? when(deal.last_contact_at) : '記録なし'}</span></p>}
          </div>
          <Button size="sm" onClick={() => setShowSendEmail(true)} disabled={!deal || reloading}><Mail className="size-3.5" />メール送信</Button>
          <Button size="sm" onClick={() => setShowDocs(true)}><FileText className="size-3.5" />議事録</Button>
          <CloseButton onClick={() => { if (canClose()) onClose(); }} />
        </header>
        {error && <div role="alert" className="flex items-center gap-2 bg-fu-negative-soft px-5 py-2.5 text-[13px] text-fu-negative-text"><span className="flex-1">{error}</span>{deal && (needsReload || error.includes('読み直') || error.includes('再読み込み')) && <Button size="sm" onClick={() => { setError(''); setNeedsReload(false); void load(); }}>読み直す</Button>}{deal && !busyAny && error.includes('破棄') && <Button size="sm" onClick={() => { if (!busyAny) onClose(); }}>破棄して閉じる</Button>}</div>}
        {deal && verifyError && <div role="alert" className="flex items-center gap-2 bg-fu-warning-soft px-5 py-2 text-xs text-fu-warning-text"><span className="flex-1">{verifyError}</span><Button size="sm" onClick={() => { setVerifyError(''); verifyDealAccess(); }}>再確認</Button></div>}
        {deal && !auxReady && <div className="flex-1 px-5 py-4"><p role="status" className="rounded-fu-md bg-fu-sunken px-3 py-4 text-center text-xs text-fu-muted">商談の詳細を読み込んでいます…</p></div>}
        {deal && auxReady && (
          <>
            <DrawerTabs
              label="商談の表示切替"
              value={tab}
              onChange={changeTab}
              tabs={[
                { id: 'detail', label: '詳細', domId: detailTabId },
                { id: 'map', label: '人脈マップ', domId: mapTabId },
              ]}
            />
            <div className="flex-1 overflow-y-auto px-5 py-4">
              <DrawerTabPanel labelledBy={detailTabId} active={tab === 'detail'}>
            {auxError && <p role="alert" className="mb-2 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">{auxError}入力内容はそのまま保存できます。</p>}
            <div role="group" aria-label="ステージ" className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">{stageOptions.map((s) => (
              <button key={s.id} type="button" disabled={busy || applyingAny || reloading || agentDraftDirty} aria-pressed={deal.stage === s.id} onClick={() => setStage(s.id)} className={cn('h-8 rounded-full border px-1 text-xs font-medium whitespace-nowrap', deal.stage === s.id ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text' : 'border-fu-line-strong bg-fu-surface text-fu-body hover:bg-fu-hover')}>{s.label}</button>
            ))}</div>

            {checklist && checklist.items.length > 0 && (
              <section aria-label="ステージ別チェックリスト" className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">ステージ別チェックリスト（{checklist.stageLabel}）</h3>
                  <Badge tone={checklist.completedCount === checklist.totalCount ? 'green' : 'plain'}>
                    {checklist.completedCount} / {checklist.totalCount}
                  </Badge>
                </div>
                <ul className="space-y-1.5">
                  {checklist.items.map((item) => (
                    <li key={item.id}>
                      <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-fu-md border border-fu-line bg-fu-surface px-3 py-2 text-[13px] transition-colors hover:bg-fu-hover">
                        <input
                          type="checkbox"
                          className="size-5 shrink-0 accent-fu-accent"
                          checked={item.checked}
                          disabled={checklistBusy === item.id || applyingAny || reloading || agentDraftDirty}
                          onChange={() => void toggleChecklist(item)}
                        />
                        <span className={cn('min-w-0 flex-1 leading-5', item.checked && 'text-fu-muted line-through')}>
                          {item.label}
                          {item.required && <span className="ml-1.5 text-[11px] font-medium text-fu-negative-text">必須</span>}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <form ref={noteSectionRef} onSubmit={addNote} className="mt-5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">活動を記録</h3>
                <div role="group" aria-label="活動の種類" className="grid w-full grid-cols-4 gap-1.5 sm:hidden">
                  {(Object.keys(NOTE) as (keyof typeof NOTE)[]).map((k) => {
                    const [label, Icon] = NOTE[k];
                    const active = kind === k;
                    return (
                      <button
                        key={k}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setKind(k)}
                        className={cn(
                          'flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-fu-md border text-[11px] font-medium',
                          active ? 'border-fu-accent/50 bg-fu-accent-soft text-fu-accent-text' : 'border-fu-line-strong bg-fu-surface text-fu-body',
                        )}
                      >
                        <Icon className="size-4" />{label}
                      </button>
                    );
                  })}
                </div>
                <div className="hidden sm:block">
                  <Segments label="種類" value={kind} onChange={setKind} options={(Object.keys(NOTE) as (keyof typeof NOTE)[]).map((k) => { const [label, Icon] = NOTE[k]; return { id: k, label: <><Icon className="size-3.5" />{label}</> }; })} />
                </div>
              </div>
              <NobitaTextInput ariaLabel="活動の内容" value={note} onChange={setNote} maxLength={2000} disabled={applyingAny || reloading} placeholder="話した内容や、分かったこと（1行メモでもOK）" minHeight="76px" />
              <div className="mt-2 flex justify-end"><Button type="submit" disabled={busy || applyingAny || reloading || agentDraftDirty || !note.trim()} className="min-h-[44px] px-5 sm:min-h-0 sm:px-3">記録する</Button></div>
            </form>

            <form key={fresh} ref={form} noValidate onSubmit={save} onInput={() => bumpFormDirty((x) => x + 1)} className="mt-3 grid grid-cols-2 gap-x-3 gap-y-4 border-t border-fu-line pt-4">
              <fieldset disabled={applyingAny || reloading} className="contents">
              {canUpdateField('next_step') && <div className="col-span-2"><Field label="次の一手">{(p) => <input {...p} name="nextStep" maxLength={500} defaultValue={deal.next_step} placeholder="例：木曜に見積の前提を電話で確認" className={inputClass} />}</Field></div>}
              <div className="col-span-2"><Field label="次の一手の期限（任意・期限切れは要注意）">{(p) => <input {...p} name="nextStepDueDate" type="date" defaultValue={deal.next_step_due_date ?? ''} className={inputClass} />}</Field></div>
              <Field label="金額（万円）" error="0 以上の数字を入力してください。">{(p) => <input {...p} name="amount" type="number" required min={0} max={100_000_000} step="any" inputMode="decimal" defaultValue={deal.amount / 10_000} className={inputClass} />}</Field>
              <Field label="完了予定日" error="日付を入力してください。">{(p) => <input {...p} name="closeDate" type="date" required defaultValue={deal.close_date} className={inputClass} />}</Field>
              <div className={me.isManager ? '' : 'col-span-2'}><Field label="商談名" error="商談名を入力してください。">{(p) => <input {...p} name="name" required maxLength={100} pattern=".*\S.*" defaultValue={deal.name} className={inputClass} />}</Field></div>
              {me.isManager && <Field label="担当者">{(p) => <select {...p} name="ownerId" defaultValue={deal.owner_id} className={inputClass}>{me.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>}
              {canUpdateField('primary_contact_id') && <div className={me.isManager ? '' : 'col-span-2'}><Field label="主な担当者（任意）">{(p) => <select {...p} name="primaryContactId" value={primaryContactId} onChange={(e) => { setPrimaryContactId(e.target.value); bumpFormDirty((x) => x + 1); }} className={inputClass}><option value="">未設定</option>{primaryContactId && !visibleContacts.some((c) => c.id === primaryContactId) && (contactsInvalidated || contactsFailed || primaryContactId === (base?.primary_contact_id ?? '')) && <option value={primaryContactId}>現在の主担当者（候補一覧に表示されない連絡先）</option>}{visibleContacts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? `（${c.title}）` : ''}</option>)}</select>}</Field></div>}
              {canUpdateField('lost_reason') && <div className={me.isManager ? '' : 'col-span-2'}><Field label="失注理由（失注のときは必須）">{(p) => <input {...p} name="lostReason" maxLength={500} defaultValue={deal.lost_reason} placeholder="例：競合が価格面で優位だった" className={inputClass} />}</Field></div>}
              {canUpdateField('management_note') && deal.management_note !== undefined && <div className="col-span-2"><Field label="上長メモ（上長だけが読み書きできます）">{(p) => <NobitaTextInput {...p} name="managementNote" maxLength={1000} defaultValue={deal.management_note} disabled={applyingAny || reloading} placeholder="上長向けの内部メモ" minHeight="64px" />}</Field></div>}
              <CustomFields defs={defs} current={deal.custom} disabled={applyingAny || reloading} />
              <div className="col-span-2 flex justify-end"><Button type="submit" variant="primary" disabled={busy || applyingAny || reloading || agentDraftDirty}>変更を保存</Button></div>
              </fieldset>
            </form>

            <ContactRolesPanel
              dealId={deal.id}
              contacts={visibleContacts}
              contactsUnavailable={contactsInvalidated || contactsFailed}
              contactsError={contactsFailed ? '担当者一覧を読み込めませんでした。' : ''}
              onRetryContacts={() => { setContactsInvalidated(true); setContactsFailed(false); refreshContactsOnly(); }}
              refreshKey={rolesRev}
              invalidationRev={rolesInvalidationRev}
              allocateTick={allocateSyncTick}
              onWillReloadAfterWrite={() => {
                invalidateSnapshotsForWrite();
              }}
              onChanged={() => {
                changed();
                setFeedRev((x) => x + 1);
                setMapRev((x) => x + 1);
              }}
              onVisibilityInvalidated={(reason) => handleVisibilityInvalidated('roles', reason)}
              onLoadSuccess={(ids, tick, roleSig, roleContacts) => {
                rolesAccessLostRef.current = false;
                setKnownRoleContactIds(ids);
                syncContactsFromRoleSnapshots(roleContacts);
                if (tick > minValidSyncTickRef.current) {
                  latestRolesSnapshotRef.current = { tick, roleSig };
                  reconcileCrossPanelRoles();
                }
              }}
              onLoadError={() => {
                latestRolesSnapshotRef.current = null;
                if (rolesSyncStateRef.current !== 'ok') {
                  updateRolesSyncState('blocked');
                }
              }}
              rolesSyncState={rolesSyncState}
              onRetryRolesSync={retryCrossPanelSync}
              onDirtyChange={setRolesDirty}
              onBusyChange={setRolesBusy}
            />
            <DealTeamPanel dealId={deal.id} ownerId={deal.owner_id} me={me} onChanged={() => { changed(); setFeedRev((x) => x + 1); }} />
            <AttachmentsPanel objectType="deal" objectId={deal.id} />
            <MinutesAssistant deal={deal} onApplied={(d) => { if (dealAccessLostRef.current) return; setDeal(d); setBase(d); setPrimaryContactId(d.primary_contact_id ?? ''); setFresh((x) => x + 1); setFeedRev((x) => x + 1); setMapRev((x) => x + 1); changed(); say('議事録から更新案を反映しました。'); }} />
            <ProposalPanel dealId={deal.id} dealVersion={deal.version} dealName={deal.name} onDirtyChange={setProposalDirty} parentUnsaved={parentDirty} checkParentUnsaved={parentFormDirty} onApplyingChange={setProposalApplying} externalBusy={agentDraftApplying || reloading} onApplied={reloadAfterProposalApply} />
            <AgentDraftPanel
              dealId={deal.id}
              dealVersion={deal.version}
              refreshToken={feedRev}
              onDirtyChange={setAgentDraftDirty}
              onApplyingChange={setAgentDraftApplying}
              parentUnsaved={parentDirty}
              checkParentUnsaved={parentFormDirty}
              externalBusy={proposalApplying || busy || reloading}
              onApplied={reloadAfterProposalApply}
              onChanged={changed}
              onOpenDocument={(docId) => { setInitialDocId(docId); setShowDocs(true); }}
              onJumpTimeline={(eventId) => {
                timelineSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                setFocusTimelineEvent((prev) => ({ id: eventId, nonce: (prev?.nonce ?? 0) + 1 }));
              }}
            />

            <DealSummaryPanel
              dealId={deal.id}
              userId={me.user.id}
              onOpenDocument={(docId) => {
                setInitialDocId(docId);
                setStrictInitialDoc(true);
                setShowDocs(true);
              }}
              onFocusActivity={(eventId) => {
                setFocusTimelineEvent({ id: eventId, nonce: Date.now() });
                timelineSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
              }}
            />

            <h3 ref={timelineSectionRef} className="mt-3 border-t border-fu-line pt-4 text-sm font-medium">活動と経緯</h3>
            <div className="mt-1 pb-20 sm:pb-0"><TimelineFeed dealId={id} refreshToken={feedRev} focusEventId={focusTimelineEvent} onDraftChange={setCommentDraft} onChanged={() => changed()} /></div>
              </DrawerTabPanel>
              <DrawerTabPanel labelledBy={mapTabId} active={tab === 'map'}>
                {mapVisited && (
                  <RelationMapPanel
                    mode="deal"
                    dealId={deal.id}
                    refreshKey={mapRev}
                    invalidationRev={mapInvalidationRev}
                    allocateTick={allocateSyncTick}
                    knownContactIds={contacts.map((c) => c.id)}
                    knownContactFields={Object.fromEntries(contacts.map((c) => [c.id, { email: c.email, title: c.title, department: c.department, phone: c.phone }]))}
                    knownRoleContactIds={knownRoleContactIds}
                    stageLabelOf={stageLabelOf}
                    onDataChanged={() => {
                      invalidateSnapshotsForWrite();
                      setRolesRev((x) => x + 1);
                      setFeedRev((x) => x + 1);
                      changed();
                    }}
                    onVisibilityInvalidated={(reason) => handleVisibilityInvalidated('map', reason)}
                    onLoadSuccess={(_ids, tick, roleSig) => {
                      mapAccessLostRef.current = false;
                      if (tick > minValidSyncTickRef.current) {
                        latestMapSnapshotRef.current = { tick, roleSig };
                        reconcileCrossPanelRoles();
                      }
                    }}
                    onLoadError={() => {
                      latestMapSnapshotRef.current = null;
                      if (rolesSyncStateRef.current !== 'ok') {
                        updateRolesSyncState('blocked');
                      }
                    }}
                    rolesSyncState={rolesSyncState}
                    onRetryRolesSync={retryCrossPanelSync}
                    onDirtyChange={setMapDirty}
                    onBusyChange={setMapBusy}
                  />
                )}
              </DrawerTabPanel>
            </div>
          </>
        )}
        {deal && auxReady && tab === 'detail' && (
          <nav aria-label="クイック操作" className="sticky bottom-0 z-10 grid grid-cols-4 gap-1 border-t border-fu-line bg-fu-surface/95 px-2 py-1.5 backdrop-blur sm:hidden">
            {(Object.keys(NOTE) as (keyof typeof NOTE)[]).map((k) => {
              const [label, Icon] = NOTE[k];
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => jumpQuickNote(k)}
                  className={cn(
                    'flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-fu-md text-[11px] font-medium',
                    kind === k ? 'bg-fu-accent-soft text-fu-accent-text' : 'text-fu-body active:bg-fu-hover',
                  )}
                >
                  <Icon className="size-4" />{label}
                </button>
              );
            })}
          </nav>
        )}
      </div>
    </Modal>
    {showDocs && deal && <DocumentsDialog parentType="deal" parentId={id} initialDocId={initialDocId} strictInitialDoc={strictInitialDoc} me={me} onClose={() => { setShowDocs(false); setInitialDocId(null); setStrictInitialDoc(false); }} onChanged={() => { changed(); setFeedRev((x) => x + 1); }} />}
    {showSendEmail && deal && <SendEmailModal dealId={deal.id} dealName={deal.name} contacts={visibleContacts} onClose={() => setShowSendEmail(false)} onSent={() => { changed(); setFeedRev((x) => x + 1); }} say={say} />}
    </>
  );
}

type AssistantSuggestion = { field: string; label: string; current: unknown; suggested: unknown; reason: string; confidence: number };
type AssistantResponse = { source: string; version: number; suggestions: AssistantSuggestion[]; notice: string; fingerprint: string };

function MinutesAssistant({ deal, onApplied }: { deal: DealDetail; onApplied: (d: DealDetail) => void }) {
  // D6/WP1: the legacy minutes assistant is stopped by default. Keep it hidden until the server confirms it is enabled.
  const [legacyEnabled, setLegacyEnabled] = useState(false);
  const [text, setText] = useState('');
  const [suggestions, setSuggestions] = useState<AssistantSuggestion[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    let alive = true;
    api<{ enabled: boolean }>('GET', '/assistant/status').then(
      (r) => { if (alive) setLegacyEnabled(r.enabled === true); },
      () => { if (alive) setLegacyEnabled(false); },
    );
    return () => { alive = false; };
  }, []);
  if (!legacyEnabled) return null;
  const suggest = async () => {
    setBusy('suggest'); setError(''); setSuggestions([]); setSelected([]);
    try {
      const r = await api<AssistantResponse>('POST', '/deals/' + deal.id + '/assistant/suggestions', { text });
      setSuggestions(r.suggestions); setSelected([]); setFingerprint(r.fingerprint); setNotice(r.suggestions.length ? r.notice : '議事録から更新できる項目は見つかりませんでした。');
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const apply = async () => {
    if (selected.length === 0) return;
    setBusy('apply'); setError('');
    try {
      const r = await api<{ applied: string[]; deal: DealDetail }>('POST', '/deals/' + deal.id + '/assistant/apply', { version: deal.version, text, accept: selected, fingerprint });
      setSuggestions([]); setSelected([]); setText(''); setNotice(''); setFingerprint(''); onApplied(r.deal);
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const show = (s: AssistantSuggestion, v: unknown) => s.field === 'stage' ? stageLabel(String(v)) : s.field === 'amount' && typeof v === 'number' ? money(v) : String(v ?? '（未設定）');
  return (
    <div className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-3">
      <h3 className="text-sm font-medium">議事録から更新案（ルールベース・外部AI送信なし）</h3>
      <p className="mt-1 text-xs leading-5 text-fu-muted">議事録や商談メモを貼り付けると、ステージ・金額・完了予定日・次の一手と期限・失注理由の更新案をこのサーバー内のルールで作成します。議事録は保存・外部送信しません。内容を確認し、チェックした項目だけを「変更を保存」とは別に適用します。</p>
      <NobitaTextInput ariaLabel="議事録テキスト" value={text} onChange={(v) => { setText(v); setSuggestions([]); setSelected([]); setFingerprint(''); setNotice(''); setError(''); }} maxLength={5000} placeholder="例：ヒアリング実施。予算は1,500万円。提案書を提出することになった。&#10;次回: 見積書を送付する&#10;次の一手期限: 2027年2月5日" minHeight="76px" className="mt-2" />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={busy !== '' || !text.trim()} onClick={() => void suggest()}>{busy === 'suggest' ? '更新案を作成中…' : '更新案を作成'}</Button>
        {suggestions.length > 0 && <Button type="button" size="sm" variant="primary" disabled={busy !== '' || selected.length === 0} onClick={() => void apply()}>{busy === 'apply' ? '適用中…' : '選択した' + selected.length + '項目を適用'}</Button>}
        {text && <Button type="button" size="sm" variant="outline" disabled={busy !== ''} onClick={() => { setText(''); setSuggestions([]); setSelected([]); setFingerprint(''); setNotice(''); setError(''); }}>クリア</Button>}
      </div>
      {error && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
      {notice && <p className="mt-2 text-xs text-fu-muted">{notice}</p>}
      {suggestions.length > 0 && (
        <ul className="mt-2 space-y-2">
          {suggestions.map((s) => (
            <li key={s.field} className="rounded-fu-md border border-fu-line bg-fu-surface p-2 text-xs">
              <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={selected.includes(s.field)} onChange={() => setSelected((cur) => cur.includes(s.field) ? cur.filter((x) => x !== s.field) : [...cur, s.field])} /><span><span className="font-medium">{s.label}：{show(s, s.current)} → {show(s, s.suggested)}</span><span className="ml-1 text-fu-muted">（確信度 {Math.round(s.confidence * 100)}%）</span><span className="mt-0.5 block text-fu-muted">{s.reason}</span></span></label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
