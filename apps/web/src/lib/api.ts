import { useCallback, useEffect, useState } from 'react';

export type Stage = 'contact' | 'discovery' | 'proposal' | 'negotiation' | 'won' | 'lost';
export type Person = { id: string; name: string; role: string };
export type Capabilities = Record<string, Record<string, boolean>>;
export type Me = { user: Person; team: Person[]; isManager: boolean; isAdmin: boolean; stallDays: number; capabilities: Capabilities };
export type Deal = {
  id: string; name: string; account_id: string; account_name: string; owner_id: string; owner_name: string; stage: Stage; amount: number;
  close_date: string; next_step: string; next_step_due_date: string | null; is_next_step_overdue?: boolean; stage_since: string; touched_at: string; last_contact_at: string | null; version: number;
  primary_contact_id: string | null; lost_reason: string; management_note?: string; custom?: Record<string, unknown>;
  is_open: boolean; is_stalled: boolean; is_overdue: boolean; quiet_days: number;
};
export type DealEvent = { id: number; kind: string; body: string; old_value: string | null; new_value: string | null; created_at: string; actor: string };
export type DealDetail = Deal & { events: DealEvent[] };
export type Account = {
  id: string; name: string; industry: string; website: string; phone: string; address: string; description: string; custom?: Record<string, unknown>;
  owner_id: string; owner_name: string; version: number; can_edit: boolean;
  open_count: number; open_amount: number; stalled_count: number; stalled_amount?: number; last_touched: string | null;
  archived_at?: string | null;
};
export type Overview = {
  kpi: Record<'open' | 'stalled' | 'overdue' | 'closing' | 'won' extends infer K ? `${K & string}_count` | `${K & string}_amount` : never, number>;
  stages: { stage: Stage; count: number; amount: number; stalled_count: number; stalled_amount: number }[];
  members: { owner_id: string; owner_name: string; stage: Stage; count: number; amount: number; stalled_count: number; last_touched: string }[];
  attention: Deal[];
  moves: { id: number; kind: string; old_value: string | null; new_value: string | null; created_at: string; deal_id: string; name: string; account_name: string; owner_name: string; amount: number }[];
};

// Per tab, so a rep and a manager can be open side by side.
const KEY = 'rock-mvp-user';
export const currentUser = () => sessionStorage.getItem(KEY);
export const switchUser = (id: string | null) => { if (id) sessionStorage.setItem(KEY, id); else sessionStorage.removeItem(KEY); };

export class ApiError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

export async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, { method, signal, headers: { 'content-type': 'application/json', 'x-rock-user': currentUser() ?? '' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'サーバーにつながりません。起動しているか確かめてください。');
  }
  let data: any;
  try { data = await r.json(); }
  catch (e) {
    if ((e as Error).name === 'AbortError' || signal?.aborted) throw e;
    throw new ApiError(r.status, 'サーバーの応答を読み取れません。');
  }
  if (!r.ok) throw new ApiError(r.status, typeof data?.error === 'string' ? data.error : 'サーバーの応答を読み取れません。');
  return data as T;
}

/** Loads a path, and again every 15s (unless pollMs is null) and when the tab comes back, so a manager's screen follows the reps' updates. */
export function useData<T>(path: string, options?: { pollMs?: number | null; preserveData?: boolean }) {
  const pollMs = options?.pollMs === undefined ? 15_000 : options.pollMs;
  const preserveData = options?.preserveData === true;
  const [state, set] = useState<{ data?: T; error?: string }>({});
  const [n, bump] = useState(0);
  const reload = useCallback(() => bump((x) => x + 1), []);
  // Clear data when switching lists/archives so a previous list's rows/actions never flash under a new path.
  // Live filters (search, month, status) opt into preserveData so their controls and tables stay usable while loading.
  useEffect(() => { set((prev) => preserveData && prev.data !== undefined ? { data: prev.data } : {}); }, [path, preserveData]);
  useEffect(() => {
    const ac = new AbortController();
    // Ignore both rejected and late-resolving requests from an effect that has already been cleaned up.
    const load = () => api<T>('GET', path, undefined, ac.signal).then((data) => { if (!ac.signal.aborted) set({ data }); }, (e) => { if (!ac.signal.aborted && e.name !== 'AbortError') set((s) => ({ ...s, error: e.message })); });
    void load();
    let t: ReturnType<typeof setInterval> | undefined;
    const seen = () => { if (!document.hidden) void load(); };
    if (pollMs !== null && pollMs > 0) {
      t = setInterval(() => { if (!document.hidden) void load(); }, pollMs);
      document.addEventListener('visibilitychange', seen);
    }
    return () => { ac.abort(); if (t !== undefined) clearInterval(t); document.removeEventListener('visibilitychange', seen); };
  }, [path, n, pollMs]);
  return { ...state, reload, set };
}
