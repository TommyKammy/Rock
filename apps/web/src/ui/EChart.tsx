import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

type EChartsModule = typeof import('echarts/core');
type EChartsInstance = ReturnType<EChartsModule['init']>;
let echartsLoader: Promise<EChartsModule> | null = null;

/** Lazily register only the chart/component modules Rock uses, so ECharts stays out of the main bundle. */
function loadECharts(): Promise<EChartsModule> {
  if (!echartsLoader) {
    echartsLoader = Promise.all([
      import('echarts/core'), import('echarts/charts'), import('echarts/components'), import('echarts/renderers'),
    ]).then(([core, charts, components, renderers]) => {
      core.use([
        charts.BarChart, charts.LineChart, charts.PieChart,
        components.GridComponent, components.TooltipComponent, components.LegendComponent, components.AriaComponent, components.TitleComponent,
        renderers.CanvasRenderer,
      ]);
      return core;
    });
  }
  return echartsLoader;
}

export type ChartSelectParams = { name?: string; seriesName?: string; dataIndex?: number; value?: unknown };

/**
 * Thin React wrapper around an ECharts canvas. It lazy-loads ECharts, follows container resizes (GridStack cards,
 * window changes) through ResizeObserver, and disposes the chart on unmount. Always pair it with a nearby data table
 * or textual summary for accessibility; the canvas itself carries an aria-label.
 */
export function EChart({ option, ariaLabel, className, onSelect, fallbackText }: {
  option: Record<string, unknown>; ariaLabel: string; className?: string; onSelect?: (params: ChartSelectParams) => void; fallbackText?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsInstance | null>(null);
  const optionRef = useRef(option); optionRef.current = option;
  const selectRef = useRef(onSelect); selectRef.current = onSelect;
  const [failed, setFailed] = useState('');

  useEffect(() => {
    let cancelled = false; let observer: ResizeObserver | null = null;
    const el = hostRef.current; if (!el) return;
    loadECharts().then((echarts) => {
      if (cancelled || !hostRef.current) return;
      const chart = echarts.init(hostRef.current, undefined, { renderer: 'canvas' });
      chartRef.current = chart;
      chart.setOption(optionRef.current, { notMerge: true });
      chart.on('click', (params) => { selectRef.current?.({ name: params.name, seriesName: params.seriesName, dataIndex: params.dataIndex, value: params.value }); });
      observer = new ResizeObserver(() => { if (!cancelled) chart.resize(); });
      observer.observe(el);
    }).catch(() => { if (!cancelled) setFailed('グラフを読み込めませんでした。'); });
    return () => { cancelled = true; observer?.disconnect(); chartRef.current?.dispose(); chartRef.current = null; };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart) chart.setOption(option, { notMerge: true });
  }, [option]);

  return (
    <div className={cn('relative w-full overflow-hidden', className)}>
      {failed && <p role="alert" className="flex h-full items-center justify-center text-xs text-fu-muted">{failed}</p>}
      <div ref={hostRef} role="img" aria-label={ariaLabel} className={cn('h-full w-full', failed && 'hidden')} />
      {fallbackText && <p className="sr-only">{fallbackText}</p>}
    </div>
  );
}

