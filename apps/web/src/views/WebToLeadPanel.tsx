import { Globe } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { api, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type W2lForm = {
  id: string;
  name: string;
  slug: string;
  tokenPrefix: string;
  defaultOwnerId: string;
  defaultOwnerName: string | null;
  defaultSource: string;
  allowedOrigins: string[];
  honeypotField: string;
  enabled: boolean;
  submissionCount: number;
  lastSubmittedAt: string | null;
  updatedAt: string;
};
type AdminUser = { id: string; name: string; active: boolean };

const SOURCE_OPTIONS = [
  ['web', 'Web問い合わせ'],
  ['event', 'イベント'],
  ['referral', '紹介'],
  ['outbound', 'アウトバウンド'],
  ['phone', '電話'],
  ['other', 'その他'],
] as const;

export function WebToLeadPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data, error, reload } = useData<{ items: W2lForm[] }>('/web-to-lead/forms');
  const { data: users } = useData<AdminUser[]>('/admin/org/users');
  const activeUsers = (users ?? []).filter((u) => u.active);
  const forms = data?.items ?? [];

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [defaultOwnerId, setDefaultOwnerId] = useState('');
  const [defaultSource, setDefaultSource] = useState('web');
  const [originsText, setOriginsText] = useState('');
  const [honeypotField, setHoneypotField] = useState('_hp');
  const [enabled, setEnabled] = useState(false);
  const [issuedSecret, setIssuedSecret] = useState<{ slug: string; token: string; honeypotField: string } | null>(null);
  const [busy, setBusy] = useState('');

  const createForm = async (e: FormEvent) => {
    e.preventDefault();
    const ownerId = defaultOwnerId || activeUsers[0]?.id || '';
    if (!ownerId) {
      say('初期担当者を選択してください。', true);
      return;
    }
    setBusy('create');
    setIssuedSecret(null);
    try {
      const allowedOrigins = originsText.split(',').map((s) => s.trim()).filter(Boolean);
      const res = await api<W2lForm & { token: string }>('POST', '/web-to-lead/forms', {
        name: name.trim(),
        slug: slug.trim().toLowerCase(),
        defaultOwnerId: ownerId,
        defaultSource,
        allowedOrigins,
        honeypotField: honeypotField.trim() || '_hp',
        enabled,
      });
      setIssuedSecret({ slug: res.slug, token: res.token, honeypotField: res.honeypotField || '_hp' });
      setName('');
      setSlug('');
      setOriginsText('');
      setEnabled(false);
      await reload();
      say('Web-to-Lead フォームを作成しました。トークンはこの画面で一度だけ表示されます。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const toggle = async (f: W2lForm) => {
    setBusy(`toggle:${f.id}`);
    try {
      await api('PATCH', `/web-to-lead/forms/${f.id}`, { enabled: !f.enabled });
      await reload();
      say(`「${f.name}」を${f.enabled ? '停止' : '有効化'}しました。`);
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const rotate = async (f: W2lForm) => {
    if (!window.confirm(`「${f.name}」のフォームトークンを再発行しますか？ 旧トークンは即時無効になります。`)) return;
    setBusy(`rotate:${f.id}`);
    try {
      const res = await api<W2lForm & { token: string }>('POST', `/web-to-lead/forms/${f.id}/rotate-token`, {});
      setIssuedSecret({ slug: res.slug, token: res.token, honeypotField: res.honeypotField || '_hp' });
      await reload();
      say('フォームトークンを再発行しました。新しいトークンは一度だけ表示されます。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const remove = async (f: W2lForm) => {
    if (!window.confirm(`「${f.name}」を削除しますか？ 外部からの受付は停止します。`)) return;
    setBusy(`del:${f.id}`);
    try {
      await api('DELETE', `/web-to-lead/forms/${f.id}`);
      if (issuedSecret?.slug === f.slug) setIssuedSecret(null);
      await reload();
      say('Web-to-Lead フォームを削除しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Globe}
        title="Web-to-Lead フォーム"
        description="自社サイトの問い合わせフォームから Rock のリードを安全に受け付けます。Step 0 の外部公開 API ゲート（緊急停止・実データ承認ポリシー）、レート制限、ハッシュ化トークン、Origin 検証、ハニーポットが常に適用されます。"
      />
      <SettingsBody>
        <Stale error={error} />
        {issuedSecret && (
          <div role="status" className="mb-5 rounded-fu-md border border-fu-line-strong bg-fu-sunken p-4 text-xs">
            <p className="font-medium text-fu-ink">発行されたフォームトークン（この画面を離れると再表示できません）</p>
            <p className="mt-1 break-all font-mono">{issuedSecret.token}</p>
            <p className="mt-2 text-fu-muted">送信先例：</p>
            <pre className="mt-1 overflow-x-auto rounded border border-fu-line bg-fu-surface p-2 font-mono text-[11px]">
{`POST /api/v1/web-to-lead/${issuedSecret.slug}
X-Rock-Form-Token: ${issuedSecret.token}
Content-Type: application/json

${JSON.stringify({ companyName: '株式会社サンプル', contactName: '山田 太郎', email: 'yamada@example.jp', notes: '資料請求', [issuedSecret.honeypotField]: '' })}`}
            </pre>
          </div>
        )}

        <form onSubmit={(e) => void createForm(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-2">
          <label className="text-xs text-fu-muted">
            フォーム名
            <input aria-label="フォーム名" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="資料請求フォーム" className={cn(inputClass, 'mt-1 w-full')} />
          </label>
          <label className="text-xs text-fu-muted">
            スラッグ（URL 識別子）
            <input aria-label="フォームスラッグ" value={slug} onChange={(e) => setSlug(e.target.value)} required maxLength={64} placeholder="contact-main" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
          </label>
          <label className="text-xs text-fu-muted">
            初期担当者
            <select aria-label="初期担当者" value={defaultOwnerId || activeUsers[0]?.id || ''} onChange={(e) => setDefaultOwnerId(e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
              {activeUsers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
          <label className="text-xs text-fu-muted">
            流入元
            <select aria-label="流入元" value={defaultSource} onChange={(e) => setDefaultSource(e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
              {SOURCE_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </label>
          <label className="text-xs text-fu-muted">
            許可 Origin（カンマ区切り）
            <input aria-label="許可Origin" value={originsText} onChange={(e) => setOriginsText(e.target.value)} placeholder="https://example.jp" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
          </label>
          <label className="text-xs text-fu-muted">
            ハニーポット項目名
            <input aria-label="ハニーポット項目名" value={honeypotField} onChange={(e) => setHoneypotField(e.target.value)} maxLength={32} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-fu-body">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              作成直後に受付を有効化する
            </label>
            <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)}>
              {busy === 'create' ? '作成中…' : 'フォームを作成'}
            </Button>
          </div>
        </form>

        <div className="mt-6 border-t border-fu-line pt-5">
          {!data ? <Loading error={error} /> : forms.length === 0 ? (
            <Empty>登録された Web-to-Lead フォームはありません。</Empty>
          ) : (
            <div className={table.wrap}>
              <table className={cn(table.table, 'min-w-[820px]')}>
                <thead>
                  <tr className={table.head}>
                    <th className={table.th}>フォーム / URL</th>
                    <th className={table.th}>初期担当</th>
                    <th className={table.th}>許可 Origin</th>
                    <th className={table.th}>状態</th>
                    <th className={table.th}>受付件数</th>
                    <th className={table.th}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {forms.map((f) => (
                    <tr key={f.id} className={table.row}>
                      <td className={table.td}>
                        <p className="font-medium">{f.name}</p>
                        <p className="mt-0.5 font-mono text-xs text-fu-muted">/api/v1/web-to-lead/{f.slug}（{f.tokenPrefix}）</p>
                      </td>
                      <td className={table.td}>{f.defaultOwnerName ?? '—'}</td>
                      <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{f.allowedOrigins.join(', ') || '未設定'}</td>
                      <td className={table.td}><Badge tone={f.enabled ? 'green' : 'plain'}>{f.enabled ? '受付中' : '停止中'}</Badge></td>
                      <td className={cn(table.td, 'text-xs tabular-nums')}>
                        {f.submissionCount}件
                        {f.lastSubmittedAt && <p className="text-fu-muted">{when(f.lastSubmittedAt)}</p>}
                      </td>
                      <td className={table.td}>
                        <div className="flex flex-wrap gap-1.5">
                          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void toggle(f)}>
                            {f.enabled ? '停止' : '有効化'}
                          </Button>
                          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void rotate(f)}>
                            トークン再発行
                          </Button>
                          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void remove(f)}>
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
      </SettingsBody>
    </section>
  );
}
