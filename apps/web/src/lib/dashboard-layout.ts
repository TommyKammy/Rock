import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';

export type WidgetLayout = { id: string; x: number; y: number; w: number; h: number };
export type LayoutResponse = { page: string; layout: WidgetLayout[] | null; version: number; updatedAt: string | null };

/** Overlay a saved placement onto the current default widget list, ignoring unknown/missing or out-of-range entries. */
export function normalizeLayout(defaults: WidgetLayout[], saved: unknown): WidgetLayout[] {
  const entries = new Map<string, WidgetLayout>();
  if (Array.isArray(saved)) {
    for (const raw of saved) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== 'string' || typeof r.x !== 'number' || typeof r.y !== 'number' || typeof r.w !== 'number' || typeof r.h !== 'number') continue;
      if (![r.x, r.y, r.w, r.h].every(Number.isInteger)) continue;
      entries.set(r.id, { id: r.id, x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number });
    }
  }
  return defaults.map((d) => {
    const s = entries.get(d.id); if (!s) return { ...d };
    const w = Math.min(12, Math.max(1, s.w)); const x = Math.max(0, Math.min(s.x, 12 - w));
    return { id: d.id, x, y: Math.max(0, Math.min(200, s.y)), w, h: Math.max(1, Math.min(30, s.h)) };
  });
}

/** Load and save one user's persisted dashboard layout. The layout API is tenant/RLS isolated and versioned. */
export function useDashboardLayout(page: string, defaults: WidgetLayout[]) {
  const defaultsRef = useRef(defaults);
  const [savedLayout, setSavedLayout] = useState<WidgetLayout[]>(() => defaults.map((d) => ({ ...d })));
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => api<LayoutResponse>('GET', '/dashboard-layouts/' + page).then((res) => {
    const next = normalizeLayout(defaultsRef.current, res.layout);
    setSavedLayout(next); setVersion(res.version); setError('');
  }, (e: Error) => { setError(e.message); }), [page]);
  useEffect(() => {
    let active = true;
    api<LayoutResponse>('GET', '/dashboard-layouts/' + page).then((res) => {
      if (!active) return;
      setSavedLayout(normalizeLayout(defaultsRef.current, res.layout)); setVersion(res.version); setLoaded(true);
    }, (e: Error) => { if (active) { setError(e.message); setLoaded(true); } });
    return () => { active = false; };
  }, [page]);
  const save = useCallback(async (next: WidgetLayout[]): Promise<WidgetLayout[]> => {
    try {
      const res = await api<LayoutResponse>('PUT', '/dashboard-layouts/' + page, { layout: next, version });
      const normalized = normalizeLayout(defaultsRef.current, res.layout);
      setSavedLayout(normalized); setVersion(res.version); setError('');
      return normalized;
    } catch (e) { setError((e as Error).message); throw e; }
  }, [page, version]);
  return { savedLayout, version, loaded, error, clearError: () => setError(''), save, reload: load };
}
