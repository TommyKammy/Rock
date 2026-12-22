// Shared ECharts styling for Rock. Keeps chart colours, typography and tooltip behaviour aligned with the Loopo-based UI.
export const CHART_COLORS = ['#fd4b23', '#4d98fe', '#18b170', '#d99a06', '#8f67e8', '#0f9d8f', '#f06aa5', '#8a8a8a'];
export const CHART_TEXT = '#6b6b6b';
export const CHART_INK = '#2d2d2d';
export const CHART_LINE = '#ececec';

/** Compact yen label for axis ticks, e.g. 1200000 -> 120万円. */
export function compactYen(v: number): string {
  const n = Number(v) || 0; const abs = Math.abs(n);
  if (abs >= 100_000_000) return (n / 100_000_000).toFixed(1).replace(/\.0$/, '') + '億円';
  if (abs >= 10_000) return Math.round(n / 10_000).toLocaleString('ja-JP') + '万円';
  return Math.round(n).toLocaleString('ja-JP') + '円';
}

export const baseChartOption = (): Record<string, any> => ({
  color: CHART_COLORS,
  animationDuration: 350,
  textStyle: { fontFamily: '"Geist Variable", "Hiragino Sans", "Noto Sans JP", sans-serif', color: CHART_INK },
  aria: { enabled: true },
  tooltip: {
    renderMode: 'richText', confine: true, backgroundColor: '#1f1f1f', borderWidth: 0,
    padding: [8, 10], textStyle: { color: '#ffffff', fontSize: 12 },
  },
});

export const categoryAxis = (data: string[], extra: Record<string, any> = {}): Record<string, any> => ({
  type: 'category', data, axisTick: { show: false }, axisLine: { lineStyle: { color: CHART_LINE } },
  axisLabel: { color: CHART_TEXT, fontSize: 11, interval: 0 }, ...extra,
});

export const valueAxis = (extra: Record<string, any> = {}): Record<string, any> => ({
  type: 'value', splitLine: { lineStyle: { color: '#f2f2f2' } }, axisLabel: { color: CHART_TEXT, fontSize: 11 },
  ...extra,
});

export const chartLegend = (extra: Record<string, any> = {}): Record<string, any> => ({
  bottom: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, itemGap: 14,
  textStyle: { color: CHART_TEXT, fontSize: 11 }, ...extra,
});
