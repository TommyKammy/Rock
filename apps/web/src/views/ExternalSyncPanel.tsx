import { AlertTriangle, CheckCircle2, Mail, RefreshCw, Unplug } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { api, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type SyncProvider = 'google' | 'microsoft';
type SyncConnection = {
  id: string;
  provider: SyncProvider;
  accountEmail: string;
  enabled: boolean;
  scopes: string[];
  hasToken: boolean;
  hasRefreshToken: boolean;
  tokenExpiresAt: string | null;
  status: 'disconnected' | 'connected' | 'needs_reauth' | 'error';
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  knownContactsOnly: boolean;
  lastSyncedAt: string | null;
  updatedAt: string;
};
type SyncActivity = {
  id: string;
  connectionId: string;
  provider: SyncProvider;
  kind: 'email' | 'calendar';
  subject: string;
  snippet: string;
  participants: string[];
  occurredAt: string;
  recordedDealId: string | null;
};
type DealOption = { id: string; name: string; account_name?: string | null; is_open?: boolean };

const PROVIDER_LABEL: Record<SyncProvider, string> = {
  google: 'Google Workspace（Gmail / カレンダー）',
  microsoft: 'Microsoft 365（Outlook / カレンダー）',
};

const STATUS_BADGE: Record<SyncConnection['status'], { label: string; tone: 'green' | 'yellow' | 'red' | 'plain' }> = {
  connected: { label: '接続済み', tone: 'green' },
  needs_reauth: { label: '要再認証', tone: 'red' },
  error: { label: 'エラー', tone: 'yellow' },
  disconnected: { label: '未接続', tone: 'plain' },
};

const ERROR_MESSAGE: Record<string, string> = {
  TOKEN_EXPIRED_REAUTH_REQUIRED: 'トークンの有効期限が切れたため同期を停止しました。「再認証（OAuth 開始）」から再連携してください。',
  EMAIL_SEND_FAILED: '直前の外部メール送信は拒否されました。接続状態と宛先を確認して再試行してください。',
  EMAIL_SEND_UNKNOWN: '直前の外部メール送信の結果を確認できませんでした。重複送信を避けるため、プロバイダーの送信済みフォルダーを確認してから対応してください。',
  SYNC_FAILED: '直前の定期同期に失敗しました。「今すぐ同期」または再認証で回復してください。',
};

export function ExternalSyncPanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const { data: conns, error: connError, reload: reloadConns } = useData<{ items: SyncConnection[] }>('/sync/connections');
  const { data: acts, error: actError, reload: reloadActs } = useData<{ items: SyncActivity[] }>('/sync/activities?recorded=0');
  const { data: deals } = useData<DealOption[]>('/deals');

  const [busy, setBusy] = useState('');
  const [oauthState, setOauthState] = useState<{ provider: SyncProvider; authorizeUrl: string; state: string; expiresAt: string } | null>(null);
  const [oauthCode, setOauthCode] = useState('');
  const [dealMap, setDealMap] = useState<Record<string, string>>({});

  // Non-production manual setup fallback (hidden inside collapsed details)
  const [manualProvider, setManualProvider] = useState<SyncProvider>('google');
  const [manualEmail, setManualEmail] = useState('');
  const [manualToken, setManualToken] = useState('');
  const [manualRefreshToken, setManualRefreshToken] = useState('');

  const items = conns?.items ?? [];
  const activities = acts?.items ?? [];
  const openDeals = (deals ?? []).filter((d) => d.is_open !== false);

  const reloadAll = async () => {
    await Promise.all([reloadConns(), reloadActs()]);
  };

  const startOAuth = async (provider: SyncProvider) => {
    setBusy(`oauth:${provider}`);
    try {
      const res = await api<{ provider: SyncProvider; authorizeUrl: string; state: string; expiresAt: string }>(
        'POST',
        `/sync/oauth/${provider}/start`,
        {},
      );
      setOauthState(res);
      setOauthCode('');
      say(`${PROVIDER_LABEL[provider]}の認証URLを発行しました。認可後にコードを入力してください。`);
    } catch (e) {
      say((e as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const completeOAuth = async (e: FormEvent) => {
    e.preventDefault();
    if (!oauthState || !oauthCode.trim()) return;
    setBusy('oauth:callback');
    try {
      await api('POST', `/sync/oauth/${oauthState.provider}/callback`, {
        code: oauthCode.trim(),
        state: oauthState.state,
      });
      setOauthState(null);
      setOauthCode('');
      await reloadAll();
      say('OAuth 連携を完了しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const runSync = async (conn: SyncConnection) => {
    setBusy(`run:${conn.id}`);
    try {
      const r = await api<{ fetched: number; inserted: number; updated: number; deleted: number; skippedUnknown?: number }>(
        'POST',
        `/sync/connections/${conn.id}/run`,
        {},
      );
      await reloadAll();
      say(`同期完了：取得 ${r.fetched}件 / 追加 ${r.inserted}件 / 更新 ${r.updated}件 / 未知宛先除外 ${r.skippedUnknown ?? 0}件`);
    } catch (err) {
      await reloadConns();
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const toggleKnownOnly = async (conn: SyncConnection) => {
    setBusy(`known:${conn.id}`);
    try {
      await api('PATCH', `/sync/connections/${conn.id}`, { knownContactsOnly: !conn.knownContactsOnly });
      await reloadConns();
      say(conn.knownContactsOnly ? '既知限定フィルタを解除しました。' : '既知の取引先・担当者のみ取り込む設定にしました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const revoke = async (conn: SyncConnection) => {
    if (!window.confirm(`${PROVIDER_LABEL[conn.provider]}のトークンを失効して連携を解除しますか？`)) return;
    setBusy(`revoke:${conn.id}`);
    try {
      const res = await api<{ upstreamRevoked?: boolean }>('POST', `/sync/connections/${conn.id}/revoke`, {});
      await reloadConns();
      say(res.upstreamRevoked
        ? '上流トークンを失効し、連携を解除しました。'
        : 'Rock 内のトークンを削除し連携を解除しました（上流での失効はプロバイダー側の設定画面でも確認してください）。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const saveManual = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('manual');
    try {
      await api('POST', '/sync/connections', {
        provider: manualProvider,
        accountEmail: manualEmail.trim(),
        enabled: true,
        accessToken: manualToken.trim(),
        refreshToken: manualRefreshToken.trim() || undefined,
        knownContactsOnly: true,
      });
      setManualEmail('');
      setManualToken('');
      setManualRefreshToken('');
      await reloadConns();
      say('開発・検証用の同期接続を保存しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const recordToDeal = async (act: SyncActivity) => {
    const dealId = dealMap[act.id];
    if (!dealId) {
      say('記録先の商談を選択してください。', true);
      return;
    }
    setBusy(`rec:${act.id}`);
    try {
      await api('POST', `/sync/activities/${act.id}/record`, { dealId });
      await reloadActs();
      say('商談の活動履歴に記録しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={Mail}
        title="メール・予定同期"
        description="Google Workspace / Microsoft 365 と個人単位で OAuth 連携し、既知の取引先・担当者に一致するメール・予定のみ差分同期します。トークンは AES-256-GCM で暗号化保管され、自動更新されます。"
      />
      <SettingsBody>
        <Stale error={connError || actError} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" disabled={Boolean(busy)} onClick={() => void startOAuth('google')}>
            Google Workspace を OAuth 連携
          </Button>
          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void startOAuth('microsoft')}>
            Microsoft 365 を OAuth 連携
          </Button>
          <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void reloadAll()}>
            <RefreshCw className="mr-1 size-3.5" aria-hidden="true" />
            再読み込み
          </Button>
        </div>

        {oauthState && (
          <form onSubmit={(e) => void completeOAuth(e)} className="mt-4 rounded-fu-md border border-fu-accent bg-fu-accent-soft/40 p-4 text-xs">
            <p className="font-medium text-fu-ink">{PROVIDER_LABEL[oauthState.provider]} の認可を完了してください</p>
            <p className="mt-1 text-fu-muted">有効期限: {when(oauthState.expiresAt)}。以下の URL を開いて同意後、取得した認可コード（code）を貼り付けてください。</p>
            <p className="mt-2 break-all rounded border border-fu-line bg-fu-surface p-2 font-mono text-[11px]">{oauthState.authorizeUrl}</p>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="min-w-[240px] flex-1 text-fu-muted">
                認可コード（code）
                <input
                  aria-label="OAuth認可コード"
                  value={oauthCode}
                  onChange={(e) => setOauthCode(e.target.value)}
                  required
                  placeholder="4/0A..."
                  className={cn(inputClass, 'mt-1 w-full font-mono text-xs')}
                />
              </label>
              <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)}>
                {busy === 'oauth:callback' ? '確認中…' : '連携を確定'}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setOauthState(null)}>
                キャンセル
              </Button>
            </div>
          </form>
        )}

        <div className="mt-6 space-y-3">
          <h3 className="text-sm font-medium">接続状況</h3>
          {!conns ? (
            <Loading error={connError} />
          ) : items.length === 0 ? (
            <Empty>連携済みのメール・予定アカウントはありません。</Empty>
          ) : (
            <div className="space-y-3">
              {items.map((conn) => {
                const badge = STATUS_BADGE[conn.status] ?? STATUS_BADGE.disconnected;
                const errorBanner = conn.lastErrorCode ? (ERROR_MESSAGE[conn.lastErrorCode] ?? `エラーが発生しました（${conn.lastErrorCode}）。再認証または再試行してください。`) : '';
                return (
                  <div key={conn.id} className="rounded-fu-md border border-fu-line bg-fu-surface p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium">{PROVIDER_LABEL[conn.provider]}</p>
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                          {conn.knownContactsOnly && <Badge tone="plain">既知の取引先・担当者のみ</Badge>}
                        </div>
                        <p className="mt-1 text-xs text-fu-muted">
                          {conn.accountEmail}
                          {' / '}更新トークン: {conn.hasRefreshToken ? '登録済み' : '未登録'}
                          {conn.tokenExpiresAt ? ` / 有効期限: ${when(conn.tokenExpiresAt)}` : ''}
                          {conn.lastSyncedAt ? ` / 最終同期: ${when(conn.lastSyncedAt)}` : ' / 未同期'}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <Button size="sm" variant="primary" disabled={Boolean(busy) || !conn.enabled} onClick={() => void runSync(conn)}>
                          <RefreshCw className="mr-1 size-3.5" aria-hidden="true" />
                          {busy === `run:${conn.id}` ? '同期中…' : '今すぐ同期'}
                        </Button>
                        <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void startOAuth(conn.provider)}>
                          {conn.status === 'needs_reauth' ? '再認証（OAuth 開始）' : '再連携'}
                        </Button>
                        <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void toggleKnownOnly(conn)}>
                          {conn.knownContactsOnly ? '全件取込へ' : '既知限定へ'}
                        </Button>
                        <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void revoke(conn)}>
                          <Unplug className="mr-1 size-3.5" aria-hidden="true" />
                          連携解除（失効）
                        </Button>
                      </div>
                    </div>
                    {errorBanner && (
                      <div role="alert" className="mt-3 flex items-start gap-2 rounded-fu-md border border-fu-danger/40 bg-fu-danger/5 px-3 py-2 text-xs text-fu-danger">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        <span>{errorBanner}</span>
                      </div>
                    )}
                    {!errorBanner && conn.status === 'connected' && (
                      <p className="mt-2 flex items-center gap-1.5 text-xs text-fu-muted">
                        <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
                        自動更新・定期同期の対象です（5 分間隔）。
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="mt-6 border-t border-fu-line pt-5">
          <h3 className="text-sm font-medium">未記録の同期済みアクティビティ</h3>
          <p className="mt-1 text-xs text-fu-muted">商談に記録したい項目だけを選んで紐付けます。未記録で保持期間を超えた項目は保持ポリシーにより自動整理対象になります。</p>
          <div className="mt-3">
            {!acts ? (
              <Loading error={actError} />
            ) : activities.length === 0 ? (
              <Empty>未記録の同期済みメール・予定はありません。</Empty>
            ) : (
              <div className={table.wrap}>
                <table className={cn(table.table, 'min-w-[760px]')}>
                  <thead>
                    <tr className={table.head}>
                      <th className={table.th}>種別 / 日時</th>
                      <th className={table.th}>件名・抜粋</th>
                      <th className={table.th}>参加者</th>
                      <th className={table.th}>商談へ記録</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activities.map((act) => (
                      <tr key={act.id} className={table.row}>
                        <td className={table.td}>
                          <Badge tone="plain">{act.kind === 'email' ? 'メール' : '予定'}</Badge>
                          <p className="mt-1 text-xs text-fu-muted tabular-nums">{when(act.occurredAt)}</p>
                        </td>
                        <td className={table.td}>
                          <p className="max-w-[260px] truncate text-sm font-medium">{act.subject || '(件名なし)'}</p>
                          <p className="mt-0.5 max-w-[260px] truncate text-xs text-fu-muted">{act.snippet}</p>
                        </td>
                        <td className={table.td}>
                          <p className="max-w-[180px] truncate text-xs text-fu-muted">{act.participants.join(', ')}</p>
                        </td>
                        <td className={table.td}>
                          <div className="flex items-center gap-1.5">
                            <select
                              aria-label={`${act.subject || 'アクティビティ'}の記録先商談`}
                              value={dealMap[act.id] ?? ''}
                              onChange={(e) => setDealMap((m) => ({ ...m, [act.id]: e.target.value }))}
                              className={cn(selectClass, 'h-8 max-w-[180px] text-xs')}
                            >
                              <option value="">商談を選択…</option>
                              {openDeals.map((d) => (
                                <option key={d.id} value={d.id}>{d.name}</option>
                              ))}
                            </select>
                            <Button size="sm" variant="outline" disabled={Boolean(busy) || !dealMap[act.id]} onClick={() => void recordToDeal(act)}>
                              記録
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

        <details className="mt-6 border-t border-fu-line pt-4">
          <summary className="cursor-pointer text-xs font-medium text-fu-muted">開発・検証用の手動トークン設定（本番環境では無効）</summary>
          <form onSubmit={(e) => void saveManual(e)} className="mt-3 grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4 sm:grid-cols-2">
            <label className="text-xs text-fu-muted">
              プロバイダー
              <select value={manualProvider} onChange={(e) => setManualProvider(e.target.value as SyncProvider)} className={cn(selectClass, 'mt-1 w-full')}>
                <option value="google">Google Workspace</option>
                <option value="microsoft">Microsoft 365</option>
              </select>
            </label>
            <label className="text-xs text-fu-muted">
              アカウントメール
              <input value={manualEmail} onChange={(e) => setManualEmail(e.target.value)} required placeholder="user@example.com" className={cn(inputClass, 'mt-1 w-full')} />
            </label>
            <label className="text-xs text-fu-muted">
              アクセストークン
              <input type="password" value={manualToken} onChange={(e) => setManualToken(e.target.value)} required className={cn(inputClass, 'mt-1 w-full')} />
            </label>
            <label className="text-xs text-fu-muted">
              リフレッシュトークン（任意）
              <input type="password" value={manualRefreshToken} onChange={(e) => setManualRefreshToken(e.target.value)} className={cn(inputClass, 'mt-1 w-full')} />
            </label>
            <div className="sm:col-span-2">
              <Button type="submit" size="sm" variant="outline" disabled={Boolean(busy)}>
                {busy === 'manual' ? '保存中…' : '開発用接続を保存'}
              </Button>
            </div>
          </form>
        </details>
      </SettingsBody>
    </section>
  );
}
