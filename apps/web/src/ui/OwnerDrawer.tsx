import { Briefcase, Mail, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { type Deal, api } from '@/lib/api';
import { day, money, stageLabel } from '@/lib/format';
import { Avatar, Badge, Button, CloseButton, Empty, Loading, Modal } from '@/ui/kit';

export type MemberProfile = { id: string; name: string; title: string; email: string; role: string };

const STAGE_TONE = (stage: string): 'green' | 'plain' | 'blue' => stage === 'won' ? 'green' : stage === 'lost' ? 'plain' : 'blue';

/**
 * Read-only internal sales member profile. The profile endpoint is scoped to visible_users; deal counts and the
 * recent-deal list are derived only from the deals the current viewer can already load. Editing remains in Settings.
 */
export function OwnerDrawer({ ownerId, ownerName, deals: providedDeals, onClose, onOpenDeal }: {
  ownerId: string; ownerName?: string; deals?: Deal[]; onClose: () => void; onOpenDeal?: (dealId: string) => void;
}) {
  const [profile, setProfile] = useState<MemberProfile | null>(null);
  const [error, setError] = useState('');
  const [fetchedDeals, setFetchedDeals] = useState<Deal[] | null>(null);

  useEffect(() => {
    let live = true; const ac = new AbortController();
    setProfile(null); setError('');
    api<MemberProfile>('GET', '/members/' + encodeURIComponent(ownerId), undefined, ac.signal).then((p) => { if (live) setProfile(p); },
      (e: unknown) => { if (!live || (e as { name?: string }).name === 'AbortError') return; setError((e as Error).message || '担当者が見つかりません。'); });
    return () => { live = false; ac.abort(); };
  }, [ownerId]);

  useEffect(() => {
    if (providedDeals !== undefined) { setFetchedDeals(null); return; }
    let live = true; const ac = new AbortController();
    api<Deal[]>('GET', '/deals', undefined, ac.signal).then((ds) => { if (live) setFetchedDeals(ds); },
      (e: unknown) => { if (!live || (e as { name?: string }).name === 'AbortError') return; setFetchedDeals([]); });
    return () => { live = false; ac.abort(); };
  }, [ownerId, providedDeals]);

  const allDeals = providedDeals ?? fetchedDeals;
  const ownerDeals = allDeals === null ? null : [...allDeals].filter((d) => d.owner_id === ownerId).sort((a, b) => Number(b.is_open) - Number(a.is_open) || a.close_date.localeCompare(b.close_date));
  const openDeals = ownerDeals?.filter((d) => d.is_open) ?? [];
  const shownDeals = ownerDeals?.slice(0, 6) ?? [];
  const displayName = profile?.name ?? ownerName ?? '担当者';
  const title = profile?.title ?? '';
  const role = profile?.role ?? '';

  return (
    <Modal drawer label={'担当者 ' + displayName} onClose={onClose}>
      <div className="flex h-full flex-col">
        <header className="flex items-start gap-3 border-b border-fu-line px-5 py-4">
          <Avatar id={ownerId} name={displayName} size={40} />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fu-muted">社内メンバー</p>
            <h2 className="mt-0.5 text-lg leading-6 font-medium tracking-[-0.02em]">{displayName}</h2>
            {profile && <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fu-muted">{role && <Badge tone="blue">{role}</Badge>}{title || role ? <span>{title || role}</span> : null}</p>}
          </div>
          <CloseButton onClick={onClose} />
        </header>
        {error && <div className="px-5 py-4"><p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-[13px] leading-5 text-fu-negative-text">{error}</p></div>}
        {!error && !profile && <div className="flex-1 px-5 py-4"><Loading /></div>}
        {profile && !error && (
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            <section>
              <h3 className="mb-2 text-sm font-medium">プロフィール</h3>
              <dl className="overflow-hidden rounded-fu-md border border-fu-line">
                <div className="flex items-start gap-3 border-b border-fu-line px-3 py-2.5">
                  <dt className="flex w-24 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Users className="size-3.5" />ロール</dt>
                  <dd className="min-w-0 flex-1 text-[13px]">{role || <span className="text-fu-muted">未登録</span>}</dd>
                </div>
                <div className="flex items-start gap-3 border-b border-fu-line px-3 py-2.5">
                  <dt className="flex w-24 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Briefcase className="size-3.5" />役職</dt>
                  <dd className="min-w-0 flex-1 text-[13px]">{title || <span className="text-fu-muted">未登録</span>}</dd>
                </div>
                <div className="flex items-start gap-3 px-3 py-2.5">
                  <dt className="flex w-24 shrink-0 items-center gap-1.5 text-xs text-fu-muted"><Mail className="size-3.5" />メール</dt>
                  <dd className="min-w-0 flex-1 text-[13px] break-all">{profile.email ? <a href={'mailto:' + profile.email} className="underline decoration-fu-line-strong underline-offset-2 hover:decoration-fu-ink">{profile.email}</a> : <span className="text-fu-muted">未登録</span>}</dd>
                </div>
              </dl>
            </section>
            <section>
              <h3 className="mb-2 flex flex-wrap items-baseline gap-2 text-sm font-medium">担当状況 <span className="text-xs font-normal text-fu-muted">あなたが閲覧できる商談のみ</span></h3>
              {ownerDeals === null ? <Loading /> : (
                <dl className="grid grid-cols-3 gap-2">
                  <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2"><dt className="text-xs text-fu-muted">進行中</dt><dd className="mt-0.5 text-[15px] font-medium tabular-nums">{openDeals.length}件</dd></div>
                  <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2"><dt className="text-xs text-fu-muted">停滞</dt><dd className={openDeals.some((d) => d.is_stalled) ? 'mt-0.5 text-[15px] font-medium text-fu-negative-text tabular-nums' : 'mt-0.5 text-[15px] font-medium tabular-nums'}>{openDeals.filter((d) => d.is_stalled).length}件</dd></div>
                  <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2"><dt className="text-xs text-fu-muted">次の一手期限超過</dt><dd className={openDeals.some((d) => d.is_next_step_overdue) ? 'mt-0.5 text-[15px] font-medium text-fu-warning-text tabular-nums' : 'mt-0.5 text-[15px] font-medium tabular-nums'}>{openDeals.filter((d) => d.is_next_step_overdue).length}件</dd></div>
                </dl>
              )}
            </section>
            <section>
              <h3 className="mb-2 flex flex-wrap items-baseline gap-2 text-sm font-medium">担当商談 <span className="text-xs font-normal text-fu-muted">{ownerDeals === null ? '読み込み中…' : ownerDeals.length + '件（閲覧できる範囲）'}</span></h3>
              {ownerDeals === null ? <Loading /> : shownDeals.length === 0 ? <Empty>あなたが閲覧できる担当商談はありません。</Empty> : (
                <ul className="overflow-hidden rounded-fu-md border border-fu-line">
                  {shownDeals.map((d) => (
                    <li key={d.id} className="flex items-center gap-3 border-b border-fu-line px-3 py-2.5 last:border-0">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13px] font-medium">{d.name}</p>
                        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fu-muted"><Badge tone={STAGE_TONE(d.stage)}>{stageLabel(d.stage)}</Badge><span>{money(d.amount)}</span><span>完了予定 {day(d.close_date)}</span>{d.is_open && d.is_stalled && <span className="font-medium text-fu-negative-text">停滞</span>}</p>
                      </div>
                      {onOpenDeal && <Button size="sm" onClick={() => onOpenDeal(d.id)}>開く</Button>}
                    </li>
                  ))}
                </ul>
              )}
              {ownerDeals !== null && ownerDeals.length > shownDeals.length && <p className="mt-2 text-xs text-fu-muted">ほか {ownerDeals.length - shownDeals.length}件（進行中・完了予定日が近い順に表示しています）。</p>}
            </section>
            <p className="text-xs leading-5 text-fu-muted">この画面は閲覧専用です。氏名・ロールの変更は管理者が設定画面から行います。</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
