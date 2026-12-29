import { Lock, RotateCcw, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Loading, Stale } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type OverridableRole = 'rep' | 'manager';
type RoleOverride = {
  denyActions?: Record<string, string[]>;
  denyFields?: Record<string, string[]>;
};
type MatrixRow = {
  resource: string;
  actions: string[];
  overridableActions: string[];
  fields: string[];
  overridableFields: string[];
  lockedFields: string[];
  roleGrants: Record<'rep' | 'manager' | 'admin', Record<string, string[]>>;
};
type AccessPolicyResponse = {
  policyRevision: number;
  accessEpoch: string;
  overrides: Partial<Record<OverridableRole, RoleOverride>>;
  updatedAt: string | null;
  overridableRoles: OverridableRole[];
  lockedFields: Record<string, string[]>;
  adminImmutable: boolean;
  matrix: MatrixRow[];
};

const ROLE_LABEL: Record<OverridableRole, string> = {
  rep: '営業担当（rep）',
  manager: '上長（manager）',
};

function cloneOverrides(src: Partial<Record<OverridableRole, RoleOverride>>): Partial<Record<OverridableRole, RoleOverride>> {
  return JSON.parse(JSON.stringify(src ?? {})) as Partial<Record<OverridableRole, RoleOverride>>;
}

export function AccessPolicyPanel({ changed, say }: { changed: () => void; say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload, set } = useData<AccessPolicyResponse>('/admin/access-policy', { pollMs: null });
  const [activeRole, setActiveRole] = useState<OverridableRole>('rep');
  const [draft, setDraft] = useState<Partial<Record<OverridableRole, RoleOverride>>>({});
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');

  const dirty = Boolean(data) && JSON.stringify(draft) !== JSON.stringify(data?.overrides ?? {});

  useEffect(() => {
    if (data) setDraft(cloneOverrides(data.overrides));
  }, [data?.policyRevision, data?.accessEpoch]);

  const toggleAction = (role: OverridableRole, resource: string, action: string) => {
    if (busy !== '') return;
    setDraft((prev) => {
      const next = cloneOverrides(prev);
      const roleCfg = next[role] ?? {};
      const denyMap = roleCfg.denyActions ?? {};
      const cur = new Set(denyMap[resource] ?? []);
      if (cur.has(action)) cur.delete(action);
      else cur.add(action);
      if (cur.size > 0) denyMap[resource] = [...cur].sort();
      else delete denyMap[resource];
      if (Object.keys(denyMap).length > 0) roleCfg.denyActions = denyMap;
      else delete roleCfg.denyActions;
      if (Object.keys(roleCfg).length > 0) next[role] = roleCfg;
      else delete next[role];
      return next;
    });
  };

  const toggleField = (role: OverridableRole, resource: string, field: string) => {
    if (busy !== '') return;
    setDraft((prev) => {
      const next = cloneOverrides(prev);
      const roleCfg = next[role] ?? {};
      const denyMap = roleCfg.denyFields ?? {};
      const cur = new Set(denyMap[resource] ?? []);
      if (cur.has(field)) cur.delete(field);
      else cur.add(field);
      if (cur.size > 0) denyMap[resource] = [...cur].sort();
      else delete denyMap[resource];
      if (Object.keys(denyMap).length > 0) roleCfg.denyFields = denyMap;
      else delete roleCfg.denyFields;
      if (Object.keys(roleCfg).length > 0) next[role] = roleCfg;
      else delete next[role];
      return next;
    });
  };

  const save = async () => {
    if (!data) return;
    setBusy('save');
    setActionError('');
    try {
      const res = await api<AccessPolicyResponse>('PUT', '/admin/access-policy', {
        expectedRevision: data.policyRevision,
        overrides: draft,
      });
      set({ data: res });
      setDraft(cloneOverrides(res.overrides));
      changed();
      say(`権限ポリシーを更新しました（rev ${res.policyRevision} / ${res.accessEpoch}）。`);
    } catch (err) {
      const msg = (err as Error).message;
      setActionError(msg);
      say(msg, true);
    } finally {
      setBusy('');
    }
  };

  const reset = async () => {
    if (!data || !window.confirm('権限ポリシーの上書きをすべて解除し、既定設定へ戻しますか？')) return;
    setBusy('reset');
    setActionError('');
    try {
      const res = await api<AccessPolicyResponse>('POST', '/admin/access-policy/reset', {
        expectedRevision: data.policyRevision,
      });
      set({ data: res });
      setDraft(cloneOverrides(res.overrides));
      changed();
      say(`既定ポリシーへ戻しました（rev ${res.policyRevision}）。`);
    } catch (err) {
      const msg = (err as Error).message;
      setActionError(msg);
      say(msg, true);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={ShieldCheck}
        title="権限ポリシー管理"
        description="営業担当（rep）および上長（manager）の操作・項目権限を制限できます。管理者（admin）は締め出し防止のため変更不可で、ベースラインを超える権限拡大（自己昇格）は拒否されます。"
      />
      <SettingsBody>
        <Stale error={error} />
        {actionError && (
          <div role="alert" className="mb-4 flex items-center justify-between gap-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
            <span>{actionError}</span>
            <Button size="sm" variant="outline" onClick={() => { setActionError(''); reload(); }}>最新を再読込</Button>
          </div>
        )}
        {!data && !error && <Loading />}
        {data && (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="blue">版 rev {data.policyRevision}</Badge>
                <span className="font-mono text-[11px] text-fu-muted">epoch: {data.accessEpoch}</span>
                <Badge tone="green"><Lock className="mr-1 size-3" />admin 固定（変更不可）</Badge>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" disabled={busy !== ''} onClick={() => void reset()}>
                  <RotateCcw className="size-3.5" />既定へ戻す
                </Button>
                <Button size="sm" variant="primary" disabled={busy !== '' || !dirty} onClick={() => void save()}>
                  変更を保存
                </Button>
              </div>
            </div>

            <div role="group" aria-label="対象ロール" className="mb-4 flex gap-2">
              {(['rep', 'manager'] as const).map((r) => (
                <Button
                  key={r}
                  size="sm"
                  variant={activeRole === r ? 'primary' : 'outline'}
                  aria-pressed={activeRole === r}
                  onClick={() => setActiveRole(r)}
                >
                  {ROLE_LABEL[r]}
                </Button>
              ))}
            </div>

            <div className="space-y-3">
              {data.matrix.map((row) => {
                const overridableActSet = new Set(row.overridableActions);
                const baseRoleActions = Object.keys(row.roleGrants[activeRole] ?? {}).filter((a) => overridableActSet.has(a));
                const overridableFieldList = row.overridableFields ?? [];
                const deniedActions = new Set(draft[activeRole]?.denyActions?.[row.resource] ?? []);
                const deniedFields = new Set(draft[activeRole]?.denyFields?.[row.resource] ?? []);
                const locked = new Set(row.lockedFields);
                if (baseRoleActions.length === 0 && overridableFieldList.length === 0) return null;
                return (
                  <article key={row.resource} className="rounded-fu-md border border-fu-line bg-fu-surface p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-medium text-fu-ink">{row.resource}</h3>
                      {row.lockedFields.length > 0 && (
                        <span className="text-[11px] text-fu-muted">保護項目: {row.lockedFields.join(', ')}</span>
                      )}
                    </div>
                    {baseRoleActions.length > 0 && (
                      <div className="mt-2">
                        <p className="text-[11px] font-medium text-fu-muted">操作（チェックを外すと拒否）</p>
                        <div className="mt-1 flex flex-wrap gap-2">
                          {baseRoleActions.map((act) => {
                            const enabled = !deniedActions.has(act);
                            return (
                              <label key={act} className={cn('flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs', enabled ? 'border-fu-line-strong bg-fu-surface text-fu-ink' : 'border-fu-negative/40 bg-fu-negative-soft text-fu-negative-text')}>
                                <input
                                  type="checkbox"
                                  checked={enabled}
                                  disabled={busy !== ''}
                                  onChange={() => toggleAction(activeRole, row.resource, act)}
                                />
                                <span>{act}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {overridableFieldList.length > 0 && (
                      <div className="mt-2.5">
                        <p className="text-[11px] font-medium text-fu-muted">項目（チェックを外すと読み書き不可）</p>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {overridableFieldList.map((f) => {
                            const allowedByBase = Object.values(row.roleGrants[activeRole] ?? {}).some((list) => list.includes(f));
                            if (!allowedByBase && !locked.has(f)) return null;
                            if (!allowedByBase && locked.has(f)) {
                              return (
                                <span key={f} className="inline-flex items-center gap-1 rounded border border-fu-line bg-fu-sunken px-2 py-0.5 text-[11px] text-fu-muted">
                                  <Lock className="size-3" />{f}（付与不可）
                                </span>
                              );
                            }
                            const enabled = !deniedFields.has(f);
                            return (
                              <label key={f} className={cn('flex cursor-pointer items-center gap-1 rounded border px-2 py-0.5 text-[11px]', enabled ? 'border-fu-line bg-fu-surface text-fu-body' : 'border-fu-negative/40 bg-fu-negative-soft text-fu-negative-text')}>
                                <input
                                  type="checkbox"
                                  checked={enabled}
                                  disabled={busy !== ''}
                                  onChange={() => toggleField(activeRole, row.resource, f)}
                                />
                                <span>{f}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )}
      </SettingsBody>
    </section>
  );
}
