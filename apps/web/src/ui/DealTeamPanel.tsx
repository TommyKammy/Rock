import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { Users } from 'lucide-react';
import { type Me, type Person, api } from '@/lib/api';
import { Badge, Button, selectClass } from '@/ui/kit';

export type DealTeamMember = {
  id: string;
  dealId: string;
  userId: string;
  userName: string | null;
  role: 'co_owner' | 'support' | 'viewer';
  accessLevel: 'read' | 'write';
  createdBy: string;
  createdAt: string;
};

const TEAM_ROLE_LABEL: Record<DealTeamMember['role'], string> = {
  co_owner: '共同担当',
  support: 'サポート',
  viewer: '閲覧のみ',
};

const ACCESS_LABEL: Record<DealTeamMember['accessLevel'], string> = {
  read: '閲覧のみ',
  write: '閲覧・編集',
};

/** Self-contained deal team sharing panel. Errors stay inside this panel without affecting DealDrawer dirty state. */
export function DealTeamPanel({
  dealId,
  ownerId,
  me,
  onChanged,
}: {
  dealId: string;
  ownerId: string;
  me: Me;
  onChanged?: () => void;
}) {
  const canManage = Boolean(
    me.isAdmin || ownerId === me.user.id || me.team.some((u) => u.id === ownerId),
  );
  const headingId = useId();
  const formHeadingId = useId();
  const userSelectId = useId();
  const roleSelectId = useId();
  const accessSelectId = useId();

  const [members, setMembers] = useState<DealTeamMember[]>([]);
  const [users, setUsers] = useState<Person[]>([]);
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState<DealTeamMember['role']>('support');
  const [accessLevel, setAccessLevel] = useState<DealTeamMember['accessLevel']>('read');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ items: DealTeamMember[] }>('GET', `/deals/${dealId}/team`);
      setMembers(res.items ?? []);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [dealId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!canManage) return;
    let alive = true;
    api<Person[]>('GET', '/users').then(
      (list) => {
        if (alive) setUsers(list);
      },
      (e) => {
        if (alive) setError((e as Error).message);
      },
    );
    return () => {
      alive = false;
    };
  }, [canManage]);

  const candidates = users.filter(
    (u) => u.id !== ownerId && !members.some((m) => m.userId === u.id),
  );

  const addMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!userId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api('POST', `/deals/${dealId}/team`, { userId, role, accessLevel });
      setUserId('');
      setRole('support');
      setAccessLevel('read');
      await load();
      setNotice('商談チームへ追加しました。');
      onChanged?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (m: DealTeamMember) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api('DELETE', `/deals/${dealId}/team/${m.userId}`);
      await load();
      setNotice(`${m.userName ?? m.userId}を商談チームから外しました。`);
      onChanged?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby={headingId} className="mt-4 rounded-fu-md border border-fu-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-medium">
          <Users className="size-4" aria-hidden="true" />
          商談チーム・共有
        </h3>
        <span className="text-[11px] text-fu-muted">上長メモは共有されません</span>
      </div>
      <p className="mt-1 text-xs leading-5 text-fu-muted">
        共有メンバーには、この商談に紐づく見積・議事録・タスク・添付も一貫して共有されます。
      </p>
      {error && (
        <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-2.5 py-1.5 text-xs text-fu-negative-text">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" aria-live="polite" className="mt-2 text-xs text-fu-positive-text">
          {notice}
        </p>
      )}
      {loading ? (
        <p role="status" className="mt-2 text-xs text-fu-muted">商談チームを読み込んでいます…</p>
      ) : members.length === 0 ? (
        <p className="mt-2 text-xs text-fu-muted">追加済みの共有メンバーはいません。</p>
      ) : (
        <ul className="mt-2 divide-y divide-fu-line">
          {members.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-medium text-fu-ink">{m.userName ?? m.userId}</span>
                <Badge tone="blue">{TEAM_ROLE_LABEL[m.role] ?? m.role}</Badge>
                <Badge tone={m.accessLevel === 'write' ? 'green' : 'plain'}>
                  {ACCESS_LABEL[m.accessLevel] ?? m.accessLevel}
                </Badge>
              </div>
              {canManage && (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  aria-label={`${m.userName ?? m.userId}を商談チームから外す`}
                  onClick={() => void removeMember(m)}
                >
                  外す
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage ? (
        <form
          aria-labelledby={formHeadingId}
          onSubmit={(e) => void addMember(e)}
          className="mt-3 border-t border-fu-line pt-2.5"
        >
          <p id={formHeadingId} className="mb-2 text-xs font-medium text-fu-body">
            メンバーを追加
          </p>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] sm:items-end">
            <div className="min-w-0">
              <label htmlFor={userSelectId} className="mb-1 block text-xs text-fu-muted">
                利用者
              </label>
              <select
                id={userSelectId}
                name="userId"
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                required
                className={selectClass + ' w-full'}
              >
                <option value="">利用者を選択…</option>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}（{u.role}）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={roleSelectId} className="mb-1 block text-xs text-fu-muted">
                チーム役割
              </label>
              <select
                id={roleSelectId}
                name="role"
                value={role}
                onChange={(e) => setRole(e.target.value as DealTeamMember['role'])}
                className={selectClass}
              >
                <option value="co_owner">共同担当</option>
                <option value="support">サポート</option>
                <option value="viewer">閲覧のみ</option>
              </select>
            </div>
            <div>
              <label htmlFor={accessSelectId} className="mb-1 block text-xs text-fu-muted">
                アクセス権
              </label>
              <select
                id={accessSelectId}
                name="accessLevel"
                value={accessLevel}
                onChange={(e) => setAccessLevel(e.target.value as DealTeamMember['accessLevel'])}
                className={selectClass}
              >
                <option value="read">閲覧のみ</option>
                <option value="write">閲覧・編集</option>
              </select>
            </div>
            <Button type="submit" size="sm" variant="primary" disabled={busy || !userId}>
              追加
            </Button>
          </div>
        </form>
      ) : (
        <p className="mt-2 border-t border-fu-line pt-2 text-xs text-fu-muted">
          商談チームの追加・削除は担当者・上長・管理者のみ可能です。
        </p>
      )}
    </section>
  );
}
