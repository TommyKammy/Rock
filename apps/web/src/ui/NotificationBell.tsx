import { Bell } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Badge, Button, CloseButton, Modal } from '@/ui/kit';

type NotificationItem = { id: string; kind: string; title: string; body: string; link_type: string; link_id: string | null; read_at: string | null; created_at: string };
type NotificationPage = { items: NotificationItem[]; unread: number };
type GoPage = 'quotes' | 'tasks' | 'leads' | 'accounts' | 'contacts' | 'board';

/** Header notification center: unread count, polled list, mark-as-read and navigation to the related screen. */
export function NotificationBell({ rev, onOpenDeal, onGo }: { rev: number; onOpenDeal: (id: string) => void; onGo: (page: GoPage) => void }) {
  const [data, setData] = useState<NotificationPage | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const load = async () => { try { setData(await api<NotificationPage>('GET', '/notifications?limit=50')); setError(''); } catch { /* keep last good state while polling */ } };
  useEffect(() => { void load(); const timer = setInterval(() => { void load(); }, 20000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (rev) void load(); }, [rev]);
  const readAll = async () => {
    setBusy('all'); setError('');
    try { await api('POST', '/notifications/read-all', {}); await load(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  const click = async (n: NotificationItem) => {
    if (!n.read_at) { setBusy(n.id); try { await api('POST', '/notifications/' + n.id + '/read', {}); } catch { /* navigation still works */ } finally { setBusy(''); } }
    setOpen(false); void load();
    if (n.link_type === 'deal' && n.link_id) onOpenDeal(n.link_id);
    else if (n.link_type === 'quote') onGo('quotes');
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
        <Modal label="通知" onClose={() => setOpen(false)}>
          <div className="flex items-center justify-between px-5 pt-5 pb-4">
            <h2 className="text-base font-medium tracking-[-0.01em]">通知{unread > 0 ? '（未読 ' + unread + '件）' : ''}</h2>
            <CloseButton onClick={() => setOpen(false)} />
          </div>
          <div className="flex items-center justify-between px-5 pb-3">
            <p className="text-xs text-fu-muted">承認依頼・承認結果、タスクの割当・期限、担当の移管をお知らせします。</p>
            <Button size="sm" disabled={busy !== '' || unread === 0} onClick={() => void readAll()}>{busy === 'all' ? '処理中…' : 'すべて既読にする'}</Button>
          </div>
          {error && <p role="alert" className="mx-5 mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
          <div className="max-h-[60dvh] overflow-y-auto px-5 pb-5">
            {!data ? <p role="status" className="px-1 py-2 text-[13px] text-fu-muted">読み込んでいます…</p>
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
                </ul>}
          </div>
        </Modal>
      )}
    </>
  );
}
