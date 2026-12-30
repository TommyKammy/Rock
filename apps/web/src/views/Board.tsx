import { ArrowRight } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import type { ViewProps } from '@/App';
import { type Deal, type DealDetail, type Stage, api, useData } from '@/lib/api';
import { useAgentDraftCounts } from '@/lib/useAgentDraftCounts';
import { OPEN_STAGES, day, money, nextStage, stageLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Avatar, Badge, Loading, Stale } from '@/ui/kit';

export function Board({ me, owner, open, rev, changed, say }: ViewProps) {
  const { data, error, reload, set } = useData<Deal[]>('/deals');
  const agentDraftCounts = useAgentDraftCounts(rev);
  const [over, setOver] = useState<Stage | null>(null);
  useEffect(() => { if (rev) reload(); }, [rev, reload]);
  const deals = useMemo(() => (data ?? []).filter((d) => !owner || d.owner_id === owner), [data, owner]);
  if (!data) return <Loading error={error} />;

  const move = async (d: Deal, stage: Stage) => {
    if (d.stage === stage) return;
    set((s) => ({ ...s, data: s.data?.map((x) => (x.id === d.id ? { ...x, stage } : x)) })); // show it at once; the reload below corrects it if refused
    try { await api<DealDetail>('PATCH', `/deals/${d.id}`, { version: d.version, stage }); say(`「${d.name}」を${stageLabel(stage)}に移しました。`); }
    catch (e) { say((e as Error).message, true); }
    changed();
  };
  const column = (stage: Stage, className?: string) => {
    const xs = deals.filter((d) => d.stage === stage);
    return (
      <section key={stage} data-stage={stage} aria-label={stageLabel(stage)} className={cn('flex flex-col rounded-fu-lg bg-fu-selected/60 p-2 ring-1 ring-transparent ring-inset', over === stage && 'bg-fu-accent-soft ring-fu-accent/50', className)}>
        <header className="flex h-9 items-center gap-2 px-1.5"><h2 className="text-[13px] font-medium">{stageLabel(stage)}</h2><span className="rounded-full bg-fu-surface px-1.5 text-[11px] leading-[18px] font-medium text-fu-muted ring-1 ring-fu-line">{xs.length}</span><span className="ml-auto text-xs font-medium text-fu-muted tabular-nums">{money(xs.reduce((a, d) => a + d.amount, 0))}</span></header>
        <ul className="mt-1 grid gap-2">{xs.map((d) => <Card key={d.id} d={d} showOwner={me.isManager} draftCount={agentDraftCounts[d.id] ?? 0} open={open} move={move} hover={setOver} />)}</ul>
        {!xs.length && <p className="px-1.5 py-3 text-xs text-fu-muted">商談はありません</p>}
      </section>
    );
  };
  return (
    <>
      <Stale error={error} />
      <div className="-mx-4 overflow-x-auto px-4 pb-2 lg:-mx-6 lg:px-6">
        <div className="grid min-h-[calc(100dvh-136px)] min-w-[1120px] grid-cols-5 gap-3">
          {OPEN_STAGES.map((s) => column(s.id))}
          <div className="flex flex-col gap-3">{column('won')}{column('lost', 'flex-1')}</div>
        </div>
      </div>
    </>
  );
}

function Card({ d, showOwner, draftCount, open, move, hover }: { d: Deal; showOwner: boolean; draftCount: number; open: (id: string) => void; move: (d: Deal, s: Stage) => void; hover: (s: Stage | null) => void }) {
  const el = useRef<HTMLLIElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; sx: number; sy: number; on: boolean; to: Stage | null } | null>(null);
  const dragged = useRef(false); // swallows the click that follows a drop
  const next = nextStage(d.stage);

  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []); // the card can disappear mid-drag (a refresh): leave nothing behind

  // Mouse and pen only: on touch the page must scroll, so stages are changed with the buttons.
  // Moves are followed on window, not on the card, because a fast flick leaves the card before its first move event.
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0 || e.pointerType === 'touch' || drag.current) return;
    const li = el.current!;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, sx: scrollX, sy: scrollY, on: false, to: null };
    const end = (commit: boolean) => {
      const g = drag.current; if (!g) return;
      drag.current = null; stop.current = null;
      removeEventListener('pointermove', track); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel); removeEventListener('keydown', key);
      document.documentElement.classList.remove('dragging'); li.removeAttribute('style'); hover(null);
      if (!g.on) return;
      dragged.current = true; setTimeout(() => { dragged.current = false; }); // the click fired by this release must not open the deal
      if (commit && g.to) void move(d, g.to);
    };
    const track = (m: PointerEvent) => {
      const g = drag.current; if (!g || g.id !== m.pointerId) return;
      const dx = m.clientX - g.x; const dy = m.clientY - g.y;
      if (!g.on) {
        if (Math.hypot(dx, dy) < 6) return;
        g.on = true; document.documentElement.classList.add('dragging');
        try { li.setPointerCapture(m.pointerId); } catch { /* already released */ }
      }
      Object.assign(li.style, { translate: `${dx + scrollX - g.sx}px ${dy + scrollY - g.sy}px`, position: 'relative', zIndex: '40', pointerEvents: 'none', boxShadow: 'var(--fu-shadow-overlay)' });
      const s = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>('[data-stage]')?.dataset.stage as Stage | undefined;
      g.to = s ?? null; hover(s && s !== d.stage ? s : null);
    };
    const up = (m: PointerEvent) => { if (m.pointerId === e.pointerId) { track(m); end(true); } };
    const cancel = (m: PointerEvent) => { if (m.pointerId === e.pointerId) end(false); };
    const key = (k: KeyboardEvent) => { if (k.key === 'Escape') { k.preventDefault(); end(false); } };
    addEventListener('pointermove', track); addEventListener('pointerup', up); addEventListener('pointercancel', cancel); addEventListener('keydown', key);
    stop.current = () => end(false);
  };
  return (
    <li ref={el} onPointerDown={down}
      onClickCapture={(e) => { if (dragged.current) { e.stopPropagation(); e.preventDefault(); } }}
      className="group relative cursor-grab rounded-fu-md border border-fu-line bg-fu-surface shadow-fu-card select-none hover:border-fu-line-strong">
      <button type="button" onClick={() => open(d.id)} className="flex w-full cursor-[inherit] flex-col gap-1.5 rounded-fu-md p-3 text-left focus-visible:-outline-offset-2">
        <span className="flex w-full items-start gap-2"><span className="min-w-0 flex-1 text-[13px] leading-[18px] font-medium">{d.name}</span><span className={cn('text-xs leading-[18px]', d.is_overdue ? 'font-medium text-fu-warning-text' : 'text-fu-muted')}><span className="sr-only">完了予定 </span>{day(d.close_date)}{d.is_overdue && ' 超過'}</span></span>
        <span className="flex w-full items-center gap-2"><span className="min-w-0 truncate text-xs text-fu-muted">{d.account_name}</span><span className="ml-auto text-[13px] font-medium whitespace-nowrap tabular-nums">{money(d.amount)}</span></span>
        {d.next_step && <span className="line-clamp-1 text-xs text-fu-muted">次：{d.next_step}</span>}
        {(d.is_stalled || showOwner || draftCount > 0) && <span className="mt-0.5 flex min-h-6 w-full flex-wrap items-center gap-1.5">{showOwner && <><Avatar id={d.owner_id} name={d.owner_name} /><span className="text-xs text-fu-muted">{d.owner_name}</span></>}{d.is_stalled && <Badge tone="red">{d.quiet_days}日顧客接点なし</Badge>}{draftCount > 0 && <Badge tone="blue">AI下書き {draftCount}件</Badge>}</span>}
      </button>
      {next && <button type="button" onClick={() => move(d, next)} aria-label={`「${d.name}」を${stageLabel(next)}に進める`} title={`${stageLabel(next)}に進める`} onPointerDown={(e) => e.stopPropagation()}
        className="absolute right-2 bottom-2.5 flex size-7 items-center justify-center rounded-full border border-fu-line-strong bg-fu-surface text-fu-body opacity-0 shadow-fu-card group-hover:opacity-100 hover:bg-fu-hover focus-visible:opacity-100 pointer-coarse:opacity-100"><ArrowRight className="size-3.5" /></button>}
    </li>
  );
}
