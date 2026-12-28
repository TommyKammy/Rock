import { Bell } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Badge, Button, CloseButton, Modal, Segments, inputClass } from '@/ui/kit';

type NotificationItem = { id: string; kind: string; title: string; body: string; link_type: string; link_id: string | null; read_at: string | null; created_at: string };
type NotificationPage = { items: NotificationItem[]; unread: number };
type NotificationPreference = { emailEnabled: boolean; slackEnabled: boolean; slackChannel: string; slackMode?: 'bot' | 'webhook' | 'none'; digestEnabled: boolean; kinds: string[]; updatedAt: string | null };
type GoPage = 'quotes' | 'contracts' | 'cases' | 'tasks' | 'leads' | 'accounts' | 'contacts' | 'board';

const KIND_LABELS: Record<string, string> = {
  approval_requested: '値引き承認の依頼',
  approval_decided: '値引き承認の結果',
  task_assigned: 'タスク割当',
  task_due: 'タスク期限・超過',
  handover: '担当の移管',
  system: 'システム通知',
  contract_renewal: '契約更新アラート',
  case_assigned: 'ケース割当',
};

/** Header notification center: unread count, polled list, mark-as-read, and personal email/Slack preferences. */
export function NotificationBell({ rev, onOpenDeal, onGo }: { rev: number; onOpenDeal: (id: string) => void; onGo: (page: GoPage) => void }) {
  const [data, setData] = useState<NotificationPage | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'list' | 'prefs'>('list');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [prefs, setPrefs] = useState<NotificationPreference | null>(null);
  const [savedMsg, setSavedMsg] = useState('');

  const load = async () => { try { setData(await api<NotificationPage>('GET', '/notifications?limit=50')); setError(''); } catch { /* keep last good state while polling */ } };
  const loadPrefs = async () => {
    try { setPrefs(await api<NotificationPreference>('GET', '/notifications/preferences')); setError(''); }
    catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); const timer = setInterval(() => { void load(); }, 20000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (rev) void load(); }, [rev]);
  useEffect(() => { if (open && tab === 'prefs' && !prefs) void loadPrefs(); }, [open, tab]);

  const readAll = async () => {
    setBusy('all'); setError('');
    try { await api('POST', '/notifications/read-all', {}); await load(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  const savePrefs = async () => {
    if (!prefs) return;
    setBusy('prefs'); setError(''); setSavedMsg('');
    try {
      const saved = await api<NotificationPreference>('PUT', '/notifications/preferences', {
        emailEnabled: prefs.emailEnabled,
        slackEnabled: prefs.slackEnabled,
        slackChannel: prefs.slackChannel,
        digestEnabled: prefs.digestEnabled,
        kinds: prefs.kinds,
      });
      setPrefs(saved);
      setSavedMsg('通知設定を保存しました。');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  const updatePrefs = (patch: Partial<NotificationPreference>) => {
    if (!prefs) return;
    setSavedMsg('');
    setPrefs({ ...prefs, ...patch });
  };
  const toggleKind = (kind: string) => {
    if (!prefs) return;
    const has = prefs.kinds.includes(kind);
    updatePrefs({ kinds: has ? prefs.kinds.filter((k) => k !== kind) : [...prefs.kinds, kind] });
  };
  const click = async (n: NotificationItem) => {
    if (!n.read_at) { setBusy(n.id); try { await api('POST', '/notifications/' + n.id + '/read', {}); } catch { /* navigation still works */ } finally { setBusy(''); } }
    setOpen(false); void load();
    if (n.link_type === 'deal' && n.link_id) onOpenDeal(n.link_id);
    else if (n.link_type === 'quote') onGo('quotes');
    else if (n.link_type === 'contract') onGo('contracts');
    else if (n.link_type === 'case') onGo('cases');
    else if (n.link_type === 'task') onGo('tasks');
    else if (n.link_type === 'lead') onGo('leads');
    else if (n.link_type === 'account') onGo('accounts');
    else if (n.link_type === 'contact') onGo('contacts');
  };
  const unread = data?.unread ?? 0;
  return (
    <>
      <Button onClick={() => setOpen(true)} aria-label={unread > 0 ? '通知（未読 ' + unread + '件）' : '通知'}>
        <Bell />通知{unread > 0 && <span className="ml-1 inline-flex min-w-5 items-center justify-center rounded-full bg-fu-negative px-1.5 text-[11px] font-medium text-white" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </Button>
      {open && (
        <Modal label="通知" onClose={() => { setOpen(false); setSavedMsg(''); }}>
          <div className="flex items-center justify-between px-5 pt-5 pb-3">
            <h2 className="text-base font-medium tracking-[-0.01em]">通知{unread > 0 ? '（未読 ' + unread + '件）' : ''}</h2>
            <CloseButton onClick={() => { setOpen(false); setSavedMsg(''); }} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-3">
            <Segments label="通知メニュー" value={tab} onChange={(v) => { setTab(v); setSavedMsg(''); setError(''); }} options={[
              { id: 'list', label: '通知一覧' },
              { id: 'prefs', label: '通知設定' },
            ]} />
            {tab === 'list' && <Button size="sm" disabled={busy !== '' || unread === 0} onClick={() => void readAll()}>{busy === 'all' ? '処理中…' : 'すべて既読にする'}</Button>}
          </div>
          {error && <p role="alert" className="mx-5 mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
          {savedMsg && <p role="status" className="mx-5 mb-3 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs text-fu-ink">{savedMsg}</p>}
          <div className="max-h-[60dvh] overflow-y-auto px-5 pb-5">
            {tab === 'list' ? (
              !data ? <p role="status" className="px-1 py-2 text-[13px] text-fu-muted">読み込んでいます…</p>
                : data.items.length === 0 ? <p className="rounded-fu-md bg-fu-sunken px-3 py-2.5 text-[13px] text-fu-muted">通知はまだありません。</p>
                : <ul className="divide-y divide-fu-line rounded-fu-md border border-fu-line">
                    {data.items.map((n) => (
                      <li key={n.id}>
                        <button type="button" disabled={busy === n.id} onClick={() => void click(n)} className={'flex w-full flex-col items-start gap-0.5 px-3 py-2.5 text-left hover:bg-fu-hover focus-visible:outline-2 ' + (n.read_at ? 'opacity-70' : 'bg-fu-selected/40')}>
                          <span className="flex w-full flex-wrap items-center gap-2">
                            {!n.read_at && <Badge tone="red">未読</Badge>}
                            <span className="text-[13px] font-medium text-fu-ink">{n.title}</span>
                          </span>
                          {n.body && <span className="text-xs leading-5 text-fu-body">{n.body}</span>}
                          <span className="text-[11px] text-fu-muted">{new Date(n.created_at).toLocaleString('ja-JP')}{n.link_type ? '・クリックで関連画面を開く' : ''}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
            ) : !prefs ? (
              <p role="status" className="px-1 py-2 text-[13px] text-fu-muted">設定を読み込んでいます…</p>
            ) : (
              <div className="space-y-4 text-[13px]">
                <p className="text-xs text-fu-muted">外部チャネル（メール / Slack）への配送は既定 OFF です。サーバー側の SMTP・Slack 設定がある場合のみ配送されます。</p>
                <div className="space-y-2 rounded-fu-md border border-fu-line p-3">
                  <label className="flex items-center gap-2"><input type="checkbox" checked={prefs.emailEnabled} onChange={(e) => updatePrefs({ emailEnabled: e.target.checked })} />メールで受け取る</label>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={prefs.slackEnabled} onChange={(e) => updatePrefs({ slackEnabled: e.target.checked })} />Slack で受け取る</label>
                  {prefs.slackEnabled && prefs.slackMode === 'bot' && (
                    <label className="block pt-1 text-xs text-fu-muted">Slack チャンネル / メンバーID（Bot方式では必須）
                      <input value={prefs.slackChannel} maxLength={80} required onChange={(e) => updatePrefs({ slackChannel: e.target.value })} placeholder="例: #sales-alerts" className={inputClass + ' mt-1'} />
                    </label>
                  )}
                  {prefs.slackEnabled && prefs.slackMode === 'webhook' && (
                    <p className="pt-1 text-xs text-fu-muted">Webhook方式が有効なため、サーバー側で設定された送信先へ配送されます（チャンネル入力は不要です）。</p>
                  )}
                  {prefs.slackEnabled && (!prefs.slackMode || prefs.slackMode === 'none') && (
                    <p className="pt-1 text-xs text-fu-muted">サーバー側の Slack 接続が未設定のため、現在は配送されません（skipped）。</p>
                  )}
                  <label className="flex items-center gap-2"><input type="checkbox" checked={prefs.digestEnabled} onChange={(e) => updatePrefs({ digestEnabled: e.target.checked })} />朝のダイジェストを受け取る（予約）</label>
                </div>
                <div className="space-y-1.5 rounded-fu-md border border-fu-line p-3">
                  <p className="text-xs font-medium text-fu-body">外部通知する種別</p>
                  {Object.entries(KIND_LABELS).map(([k, label]) => (
                    <label key={k} className="flex items-center gap-2"><input type="checkbox" checked={prefs.kinds.includes(k)} onChange={() => toggleKind(k)} />{label}</label>
                  ))}
                </div>
                <div className="flex justify-end">
                  <Button variant="primary" disabled={busy === 'prefs'} onClick={() => void savePrefs()}>{busy === 'prefs' ? '保存中…' : '設定を保存'}</Button>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
