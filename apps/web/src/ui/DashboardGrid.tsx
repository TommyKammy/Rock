import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { GridStack, type GridItemHTMLElement, type GridStackWidget } from 'gridstack';
import 'gridstack/dist/gridstack.min.css';
import { ChevronDown, ChevronUp, GripVertical } from 'lucide-react';
import type { WidgetLayout } from '@/lib/dashboard-layout';
import { cn } from '@/lib/utils';
import { cardClass } from '@/ui/kit';

export type DashboardWidget = { id: string; title: string; note?: string; body: ReactNode; minW?: number; minH?: number; scroll?: boolean };

type Props = { layout: WidgetLayout[]; widgets: DashboardWidget[]; editing: boolean; onLayoutChange: (next: WidgetLayout[]) => void };

/** GridStack.save() omits w/h when they equal the default or gs-min-* value, so restore those from widget metadata. */
function snapshotLayout(grid: GridStack, widgets: DashboardWidget[]): WidgetLayout[] {
  const byId = new Map(widgets.map((w) => [w.id, w]));
  const items = grid.save(false, false, undefined, grid.getColumn()) as GridStackWidget[];
  return items.filter((i) => typeof i.id === 'string' && byId.has(i.id)).map((i) => {
    const meta = byId.get(String(i.id));
    return { id: String(i.id), x: Math.max(0, Math.round(i.x ?? 0)), y: Math.max(0, Math.round(i.y ?? 0)), w: Math.max(1, Math.round(i.w ?? meta?.minW ?? 1)), h: Math.max(1, Math.round(i.h ?? meta?.minH ?? 1)) };
  });
}

/**
 * GridStack.js wrapper for the Insights dashboard. Normal mode is static; edit mode enables drag via the header grip
 * and resize via card edges. Widgets stay React-rendered children (stable keys) while GridStack only manages placement.
 * On narrow viewports GridStack collapses to one column and the caller hides edit controls, keeping the saved 12-column
 * coordinates untouched. Keyboard users can move a widget up/down from its header buttons while editing.
 */
export function DashboardGrid({ layout, widgets, editing, onLayoutChange }: Props) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const gridInst = useRef<GridStack | null>(null);
  const widgetsRef = useRef(widgets); widgetsRef.current = widgets;
  const onLayoutChangeRef = useRef(onLayoutChange); onLayoutChangeRef.current = onLayoutChange;
  const editingRef = useRef(editing); editingRef.current = editing;

  useEffect(() => {
    const host = gridRef.current; if (!host) return;
    const grid = GridStack.init({
      column: 12, cellHeight: 84, margin: 10, mode: 'float', staticGrid: !editingRef.current,
      handle: '.widget-drag-handle', draggable: { scroll: true }, resizable: { handles: 'se,sw,e,w,s' },
      columnOpts: { breakpointForWindow: true, breakpoints: [{ w: 767, c: 1 }] },
    }, host);
    if (!grid) return;
    gridInst.current = grid;
    const emit = () => {
      if (!editingRef.current) return;
      onLayoutChangeRef.current(snapshotLayout(grid, widgetsRef.current));
    };
    grid.on('change', emit); grid.on('dragstop', emit); grid.on('resizestop', emit);
    return () => { grid.destroy(false); gridInst.current = null; };
  }, []);

  useEffect(() => {
    const grid = gridInst.current; if (!grid) return;
    grid.setStatic(!editing);
  }, [editing]);

  const moveY = (id: string, delta: number) => {
    const grid = gridInst.current; if (!grid) return;
    const el = document.getElementById('dash-widget-' + id) as GridItemHTMLElement | null;
    const node = el?.gridstackNode; if (!el || !node) return;
    grid.update(el, { y: Math.max(0, (node.y ?? 0) + delta) });
    // grid.update emits change; also send an explicit snapshot in case the position clamped back to the same value.
    onLayoutChangeRef.current(snapshotLayout(grid, widgetsRef.current));
  };

  const byId = new Map(widgets.map((w) => [w.id, w]));
  return (
    <div ref={gridRef} className={cn('grid-stack rock-dashboard-grid', editing && 'rock-grid-editing')}>
      {layout.map((pos) => {
        const w = byId.get(pos.id); if (!w) return null;
        const attrs = { 'gs-id': pos.id, 'gs-x': pos.x, 'gs-y': pos.y, 'gs-w': pos.w, 'gs-h': pos.h, 'gs-min-w': w.minW ?? 4, 'gs-min-h': w.minH ?? 3, 'gs-max-w': 12, 'gs-max-h': 14 } as Record<string, unknown>;
        return (
          <div key={pos.id} id={'dash-widget-' + pos.id} className="grid-stack-item" {...attrs}>
            <div className="grid-stack-item-content">
              <section aria-label={w.title} className={cn(cardClass, 'flex h-full min-h-0 flex-col overflow-hidden transition-shadow', editing && 'ring-1 ring-fu-line-strong shadow-fu-md')}>
                <header className={cn('flex items-start gap-2 border-b border-fu-line px-4 py-3', editing && 'bg-fu-sunken/70')}>
                  {editing && (
                    <span className="widget-drag-handle mt-0.5 inline-flex size-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-fu-sm text-fu-muted hover:bg-fu-surface hover:text-fu-ink active:cursor-grabbing" title="ドラッグして移動" aria-hidden="true"><GripVertical className="size-4" /></span>
                  )}
                  <div className="min-w-0 flex-1"><h2 className="text-[15px] font-medium tracking-[-0.01em]">{w.title}</h2>{w.note && <p className="mt-0.5 text-xs leading-5 text-fu-muted">{w.note}</p>}</div>
                  {editing && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button type="button" aria-label={w.title + 'を上へ移動'} title="上へ移動" onClick={() => moveY(w.id, -1)} className="inline-flex size-7 items-center justify-center rounded-fu-sm border border-fu-line bg-fu-surface text-fu-body hover:bg-fu-sunken"><ChevronUp className="size-3.5" /></button>
                      <button type="button" aria-label={w.title + 'を下へ移動'} title="下へ移動" onClick={() => moveY(w.id, 1)} className="inline-flex size-7 items-center justify-center rounded-fu-sm border border-fu-line bg-fu-surface text-fu-body hover:bg-fu-sunken"><ChevronDown className="size-3.5" /></button>
                    </div>
                  )}
                </header>
                <div className={cn('min-h-0 flex-1 p-4', w.scroll === false ? 'overflow-hidden' : 'overflow-auto')}>{w.body}</div>
              </section>
            </div>
          </div>
        );
      })}
    </div>
  );
}
