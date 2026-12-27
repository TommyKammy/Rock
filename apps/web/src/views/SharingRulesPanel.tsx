import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { Share2 } from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type SharingRule = {
  id: string;
  name: string;
  enabled: boolean;
  sourceOwnerId: string | null;
  sourceOwnerName: string | null;
  targetUserId: string | null;
  targetUserName: string | null;
  targetRoleId: string | null;
  targetRoleName: string | null;
  accessLevel: 'read' | 'write';
  createdAt: string;
  updatedAt: string;
};

type SharingOptions = {
  canCreateGlobal: boolean;
  sourceOwners: { id: string; name: string; role: string }[];
  targetUsers: { id: string; name: string; role: string }[];
  targetRoles: { id: string; name: string }[];
};

export function SharingRulesPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const formHeadingId = useId();
  const listHeadingId = useId();
  const nameInputId = useId();
  const sourceSelectId = useId();
  const targetSelectId = useId();

  const [rules, setRules] = useState<SharingRule[] | null>(null);
  const [options, setOptions] = useState<SharingOptions | null>(null);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [sourceOwnerId, setSourceOwnerId] = useState('');
  const [targetKind, setTargetKind] = useState<'user' | 'role'>('user');
  const [targetUserId, setTargetUserId] = useState('');
  const [targetRoleId, setTargetRoleId] = useState('');
  const [accessLevel, setAccessLevel] = useState<'read' | 'write'>('read');

  const load = useCallback(async () => {
    try {
      const [rulesRes, optRes] = await Promise.all([
        api<{ items: SharingRule[] }>('GET', '/sharing-rules'),
        api<SharingOptions>('GET', '/sharing-rules/options'),
      ]);
      setRules(rulesRes.items ?? []);
      setOptions(optRes);
      setSourceOwnerId((cur) => {
        if (optRes.canCreateGlobal) return cur;
        if (cur && optRes.sourceOwners.some((o) => o.id === cur)) return cur;
        return optRes.sourceOwners[0]?.id ?? '';
      });
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('ルール名を入力してください。');
      return;
    }
    if (targetKind === 'user' && !targetUserId) {
      setFormError('共有先の利用者を選択してください。');
      return;
    }
    if (targetKind === 'role' && !targetRoleId) {
      setFormError('共有先のロールを選択してください。');
      return;
    }
    if (!options?.canCreateGlobal && !sourceOwnerId) {
      setFormError('対象元担当者を選択してください。');
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      await api('POST', '/sharing-rules', {
        name: trimmed,
        enabled: true,
        sourceOwnerId: sourceOwnerId || null,
        targetUserId: targetKind === 'user' ? targetUserId : null,
        targetRoleId: targetKind === 'role' ? targetRoleId : null,
        accessLevel,
      });
      setName('');
      setTargetUserId('');
      setTargetRoleId('');
      setAccessLevel('read');
      await load();
      say(`共有ルール「${trimmed}」を追加しました。`);
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async (rule: SharingRule) => {
    setBusy(true);
    setError('');
    try {
      await api('PATCH', `/sharing-rules/${rule.id}`, { enabled: !rule.enabled });
      await load();
      say(`共有ルール「${rule.name}」を${rule.enabled ? '停止' : '有効化'}しました。`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleAccess = async (rule: SharingRule) => {
    const next = rule.accessLevel === 'read' ? 'write' : 'read';
    setBusy(true);
    setError('');
    try {
      await api('PATCH', `/sharing-rules/${rule.id}`, { accessLevel: next });
      await load();
      say(`共有ルール「${rule.name}」の権限を${next === 'write' ? '閲覧・編集' : '閲覧のみ'}へ変更しました。`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (rule: SharingRule) => {
    if (!window.confirm(`共有ルール「${rule.name}」を削除しますか？`)) return;
    setBusy(true);
    setError('');
    try {
      await api('DELETE', `/sharing-rules/${rule.id}`);
      await load();
      say(`共有ルール「${rule.name}」を削除しました。`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Share2}
        title="共有ルール"
        description="部門・担当者を超えた動的共有を管理します。共有対象は紐づく見積・議事録・タスク・添付にも一貫適用され、上長メモは共有されません。管理者は全社対象、上長は配下の担当者対象のみ管理できます。"
      />
      <SettingsBody>
        <Stale error={error} />
        {!rules || !options ? (
          <Loading error={error} />
        ) : (
          <div className="space-y-6">
            <form
              aria-labelledby={formHeadingId}
              onSubmit={(e) => void submit(e)}
              className="rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4"
            >
              <h3 id={formHeadingId} className="text-sm font-medium">
                共有ルールを追加
              </h3>
              {formError && (
                <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">
                  {formError}
                </p>
              )}
              <div className="mt-3 grid gap-4 md:grid-cols-2">
                <div>
                  <label htmlFor={nameInputId} className="mb-1 block text-xs font-medium text-fu-body">
                    ルール名
                  </label>
                  <input
                    id={nameInputId}
                    name="name"
                    type="text"
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (formError) setFormError('');
                    }}
                    placeholder="例：東西チーム相互参照"
                    className={cn(inputClass, 'w-full')}
                  />
                </div>
                <div>
                  <label htmlFor={sourceSelectId} className="mb-1 block text-xs font-medium text-fu-body">
                    対象元担当者
                  </label>
                  <select
                    id={sourceSelectId}
                    name="sourceOwnerId"
                    required={!options.canCreateGlobal}
                    value={sourceOwnerId}
                    onChange={(e) => setSourceOwnerId(e.target.value)}
                    className={cn(selectClass, 'w-full')}
                  >
                    {options.canCreateGlobal && <option value="">全社（全担当者）</option>}
                    {options.sourceOwners.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}（{u.role}）
                      </option>
                    ))}
                  </select>
                </div>
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-fu-body">共有先の指定方法</legend>
                  <div className="flex flex-wrap gap-4 text-xs">
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="targetKind"
                        value="user"
                        checked={targetKind === 'user'}
                        onChange={() => setTargetKind('user')}
                      />
                      利用者
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="targetKind"
                        value="role"
                        checked={targetKind === 'role'}
                        onChange={() => setTargetKind('role')}
                      />
                      ロール
                    </label>
                  </div>
                  <div>
                    <label htmlFor={targetSelectId} className="mb-1 block text-xs text-fu-muted">
                      {targetKind === 'user' ? '共有先の利用者' : '共有先のロール'}
                    </label>
                    {targetKind === 'user' ? (
                      <select
                        id={targetSelectId}
                        name="targetUserId"
                        required
                        value={targetUserId}
                        onChange={(e) => setTargetUserId(e.target.value)}
                        className={cn(selectClass, 'w-full')}
                      >
                        <option value="">利用者を選択…</option>
                        {options.targetUsers.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}（{u.role}）
                          </option>
                        ))}
                      </select>
                    ) : (
                      <select
                        id={targetSelectId}
                        name="targetRoleId"
                        required
                        value={targetRoleId}
                        onChange={(e) => setTargetRoleId(e.target.value)}
                        className={cn(selectClass, 'w-full')}
                      >
                        <option value="">ロールを選択…</option>
                        {options.targetRoles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </fieldset>
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-fu-body">アクセス権</legend>
                  <div className="flex flex-wrap gap-4 text-xs">
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="accessLevel"
                        value="read"
                        checked={accessLevel === 'read'}
                        onChange={() => setAccessLevel('read')}
                      />
                      閲覧のみ
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="accessLevel"
                        value="write"
                        checked={accessLevel === 'write'}
                        onChange={() => setAccessLevel('write')}
                      />
                      閲覧・編集
                    </label>
                  </div>
                  <p className="text-xs leading-5 text-fu-muted">
                    停止・削除したルールは即座にアクセス遮断へ反映されます。
                  </p>
                </fieldset>
              </div>
              <div className="mt-4 flex justify-end">
                <Button type="submit" variant="primary" size="sm" disabled={busy}>
                  {busy ? '追加中…' : 'ルールを追加'}
                </Button>
              </div>
            </form>

            <div>
              <h3 id={listHeadingId} className="mb-2 text-sm font-medium">
                登録済みの共有ルール
              </h3>
              {rules.length === 0 ? (
                <Empty>登録されている共有ルールはありません。</Empty>
              ) : (
                <div tabIndex={0} role="region" aria-labelledby={listHeadingId} className={table.wrap}>
                  <table className={cn(table.table, 'min-w-[780px]')}>
                    <caption className="sr-only">登録済みの共有ルール一覧</caption>
                    <thead>
                      <tr className={table.head}>
                        <th scope="col" className={table.th}>ルール名</th>
                        <th scope="col" className={table.th}>対象元</th>
                        <th scope="col" className={table.th}>共有先</th>
                        <th scope="col" className={table.th}>アクセス権</th>
                        <th scope="col" className={table.th}>状態</th>
                        <th scope="col" className={table.th}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rules.map((r) => (
                        <tr key={r.id} className={table.row}>
                          <th scope="row" className={cn(table.td, 'text-left font-medium text-fu-ink')}>
                            {r.name}
                          </th>
                          <td className={table.td}>
                            {r.sourceOwnerId ? (r.sourceOwnerName ?? r.sourceOwnerId) : '全社（全担当者）'}
                          </td>
                          <td className={table.td}>
                            {r.targetUserId
                              ? `利用者：${r.targetUserName ?? r.targetUserId}`
                              : `ロール：${r.targetRoleName ?? r.targetRoleId}`}
                          </td>
                          <td className={table.td}>
                            <Badge tone={r.accessLevel === 'write' ? 'green' : 'plain'}>
                              {r.accessLevel === 'write' ? '閲覧・編集' : '閲覧のみ'}
                            </Badge>
                          </td>
                          <td className={table.td}>
                            <Badge tone={r.enabled ? 'green' : 'plain'}>
                              {r.enabled ? '有効' : '停止中'}
                            </Badge>
                          </td>
                          <td className={table.td}>
                            <div className="flex flex-wrap gap-1">
                              <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                aria-label={`共有ルール「${r.name}」を${r.enabled ? '停止' : '有効化'}`}
                                onClick={() => void toggleEnabled(r)}
                              >
                                {r.enabled ? '停止' : '有効化'}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                aria-label={`共有ルール「${r.name}」の権限を${r.accessLevel === 'read' ? '閲覧・編集' : '閲覧のみ'}に変更`}
                                onClick={() => void toggleAccess(r)}
                              >
                                {r.accessLevel === 'read' ? '編集可へ' : '閲覧のみへ'}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                aria-label={`共有ルール「${r.name}」を削除`}
                                onClick={() => void remove(r)}
                              >
                                削除
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
