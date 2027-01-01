import { useCallback, useEffect, useRef, useState } from 'react';
import { UsersRound } from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import { Badge, Button, inputClass, selectClass } from '@/ui/kit';

type ContactOption = { id: string; name: string; title: string };
type DealContactRole = {
  id: string; contactId: string; contactName: string; contactTitle: string;
  role: 'decision_maker' | 'champion' | 'influencer' | 'evaluator' | 'procurement' | 'other';
  isPrimary: boolean; note: string;
};

const ROLE_LABELS: Record<DealContactRole['role'], string> = {
  decision_maker: '決裁者',
  champion: '推進者',
  influencer: '影響力あり',
  evaluator: '評価者',
  procurement: '購買・法務',
  other: 'その他',
};

/** Buying Committee panel for managing multiple contacts and their roles on a deal. */
export function ContactRolesPanel({ dealId, contacts, onChanged }: { dealId: string; contacts: ContactOption[]; onChanged: () => void }) {
  return <ContactRolesPanelInner key={dealId} dealId={dealId} contacts={contacts} onChanged={onChanged} />;
}

function ContactRolesPanelInner({ dealId, contacts, onChanged }: { dealId: string; contacts: ContactOption[]; onChanged: () => void }) {
  const [roles, setRoles] = useState<DealContactRole[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [contactId, setContactId] = useState('');
  const [role, setRole] = useState<DealContactRole['role']>('influencer');
  const [isPrimary, setIsPrimary] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const load = useCallback(async (opts?: { keepError?: boolean }) => {
    const seq = ++loadSeqRef.current;
    try {
      const r = await api<{ items: DealContactRole[]; contactRolesToken?: string }>('GET', `/deals/${dealId}/contacts`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setRoles(r.items);
      setToken(typeof r.contactRolesToken === 'string' ? r.contactRolesToken : null);
      // Clear selection only if the chosen contact is now registered (prevents submitting a hidden option).
      setContactId((prev) => (prev && r.items.some((item) => item.contactId === prev) ? '' : prev));
      if (!opts?.keepError) setError('');
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError((e as Error).message);
    }
  }, [dealId]);

  useEffect(() => { void load(); }, [load]);

  const add = async () => {
    if (!contactId || !token) return;
    setBusy(true); setError('');
    try {
      await api('POST', `/deals/${dealId}/contacts`, {
        contactId,
        role,
        isPrimary,
        note: note.trim(),
        contactRolesToken: token,
      });
      if (!mountedRef.current) return;
      setContactId(''); setNote(''); setIsPrimary(false);
      await load();
      if (!mountedRef.current) return;
      onChanged();
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          setError('ほかの人が先に更新しました。最新の一覧を確認してからもう一度お試しください。');
          await load({ keepError: true });
        } else if (e.code === 'CONTACT_ROLE_EXISTS') {
          setError('この担当者は登録済みです。');
          await load({ keepError: true });
        } else if (e.code === 'LOCK_CONFLICT') {
          setError('ほかの処理と重なりました。もう一度お試しください。');
        } else {
          setError(e.message);
        }
      } else {
        setError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const remove = async (cid: string) => {
    if (!token) return;
    setBusy(true); setError('');
    try {
      await api('DELETE', `/deals/${dealId}/contacts/${cid}`, { contactRolesToken: token });
      if (!mountedRef.current) return;
      await load();
      if (!mountedRef.current) return;
      onChanged();
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof ApiError && e.status === 409) {
        if (e.code === 'STALE_CONTACT_ROLES') {
          setError('ほかの人が先に更新しました。最新の一覧を確認してからもう一度お試しください。');
          await load({ keepError: true });
        } else if (e.code === 'LOCK_CONFLICT') {
          setError('ほかの処理と重なりました。もう一度お試しください。');
        } else {
          setError(e.message);
        }
      } else {
        setError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-fu-md border border-fu-line p-3">
      <h3 className="flex items-center gap-1.5 text-sm font-medium"><UsersRound className="size-4" />関係者ロール（Buying Committee）</h3>
      {error && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-2.5 py-1.5 text-xs text-fu-negative-text">{error}</p>}
      {roles.length === 0 ? (
        <p className="mt-2 text-xs text-fu-muted">登録済みの関係者はありません。</p>
      ) : (
        <ul className="mt-2 divide-y divide-fu-line">
          {roles.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
              <div className="min-w-0">
                <span className="font-medium text-fu-ink">{r.contactName}</span>
                {r.contactTitle && <span className="ml-1 text-fu-muted">({r.contactTitle})</span>}
                <Badge tone={r.role === 'decision_maker' ? 'red' : r.role === 'champion' ? 'green' : 'blue'}>{ROLE_LABELS[r.role]}</Badge>
                {r.isPrimary && <Badge tone="yellow">主担当</Badge>}
                {r.note && <p className="mt-0.5 text-fu-muted">{r.note}</p>}
              </div>
              {token !== null && <Button size="sm" disabled={busy} onClick={() => void remove(r.contactId)}>外す</Button>}
            </li>
          ))}
        </ul>
      )}
      {token !== null && contacts.some((c) => !roles.some((r) => r.contactId === c.id)) && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-fu-line pt-2.5 text-xs">
          <select aria-label="関係者を選択" value={contactId} onChange={(e) => setContactId(e.target.value)} className={selectClass}>
            <option value="">担当者を選択…</option>
            {contacts.filter((c) => !roles.some((r) => r.contactId === c.id)).map((c) => <option key={c.id} value={c.id}>{c.name}{c.title ? ` (${c.title})` : ''}</option>)}
          </select>
          <select aria-label="役割を選択" value={role} onChange={(e) => setRole(e.target.value as DealContactRole['role'])} className={selectClass}>
            {(Object.keys(ROLE_LABELS) as DealContactRole['role'][]).map((k) => <option key={k} value={k}>{ROLE_LABELS[k]}</option>)}
          </select>
          <label className="flex items-center gap-1"><input type="checkbox" checked={isPrimary} onChange={(e) => setIsPrimary(e.target.checked)} />主担当</label>
          <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="補足メモ" className={inputClass + ' w-36'} />
          <Button size="sm" variant="primary" disabled={busy || !contactId} onClick={() => void add()}>登録</Button>
        </div>
      )}
    </div>
  );
}
