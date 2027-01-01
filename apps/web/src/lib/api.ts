import { useCallback, useEffect, useRef, useState } from 'react';

export type Stage = 'contact' | 'discovery' | 'proposal' | 'negotiation' | 'won' | 'lost';
export type Person = { id: string; name: string; role: string };
export type Capabilities = Record<string, Record<string, boolean>>;
export type Me = {
  user: Person; team: Person[]; isManager: boolean; isAdmin: boolean; stallDays: number; capabilities: Capabilities;
  dealCreateFields?: string[]; dealUpdateFields?: string[]; contactCreateFields?: string[]; contactUpdateFields?: string[];
};
export type Deal = {
  id: string; name: string; account_id: string; account_name: string; owner_id: string; owner_name: string; stage: Stage; amount: number;
  close_date: string; next_step: string; next_step_due_date: string | null; is_next_step_overdue?: boolean; stage_since: string; touched_at: string; last_contact_at: string | null; version: number;
  primary_contact_id: string | null; lost_reason: string; management_note?: string; custom?: Record<string, unknown>; pipeline_id?: string | null;
  is_open: boolean; is_stalled: boolean; is_overdue: boolean; quiet_days: number;
};
export type DealEvent = { id: number; kind: string; body: string; old_value: string | null; new_value: string | null; created_at: string; actor: string };
export type DealDetail = Deal & { events: DealEvent[] };
export type Account = {
  id: string; name: string; industry: string; website: string; phone: string; address: string; description: string;
  account_code?: string; corporate_number?: string; customer_type?: 'prospect' | 'customer' | 'partner' | 'vendor' | 'other';
  account_status?: 'active' | 'inactive' | 'suspended'; billing_address?: string; payment_terms?: string;
  parent_account_id?: string | null; custom?: Record<string, unknown>;
  owner_id: string; owner_name: string; version: number; can_edit: boolean;
  open_count: number; open_amount: number; stalled_count: number; stalled_amount?: number; last_touched: string | null;
  archived_at?: string | null;
};
export type BillingCycle = 'one_time' | 'monthly' | 'annual';
export type ProductPriceWarning = { code: string; message: string };
export type Product = {
  id: string; code: string; name: string; category: string; unit: string;
  unit_price: number; min_unit_price: number | null; cost_price?: number; default_tax_rate_bp: number; billing_cycle?: BillingCycle;
  description: string; active: boolean;
  version: number; created_at: string; updated_at: string;
  warnings?: ProductPriceWarning[];
};
export type PriceBook = {
  id: string; code: string; name: string; description: string; is_default: boolean; active: boolean;
  version: number; entry_count: number; created_at: string; updated_at: string;
};
export type PriceBookEntry = {
  id: string; price_book_id: string; product_id: string; product_code: string; product_name: string;
  base_list_unit_price: number; cost_price?: number; unit_price: number; active: boolean; updated_at: string;
};
export type PriceBookDetail = PriceBook & { entries: PriceBookEntry[] };
export type ContractStatus = 'draft' | 'active' | 'pending_renewal' | 'renewed' | 'expired' | 'cancelled';
export type AssetStatus = 'planned' | 'active' | 'maintenance' | 'retired';
export type ContractLine = {
  id: string; contract_id: string; line_no: number; product_id: string | null; description: string;
  quantity: number; unit_price: number; net_amount: number; tax_rate_bp: number; billing_cycle: BillingCycle;
};
export type Contract = {
  id: string; contract_number: string; account_id: string; account_name: string | null;
  deal_id: string | null; deal_name: string | null;
  source_quote_id: string | null; source_quote_number: string | null;
  source_quote_revision: number | null; source_quote_hash?: string | null;
  title: string; status: ContractStatus; start_date: string | null; end_date: string | null;
  auto_renew: boolean; renewal_notice_days: number; billing_cycle: BillingCycle; total_amount: number;
  owner_id: string; owner_name: string | null; notes: string; version: number;
  created_by: string; created_at: string; updated_at: string; archived_at: string | null;
};
export type InstalledAsset = {
  id: string; asset_code: string; account_id: string; account_name: string | null;
  contract_id: string | null; contract_number: string | null;
  product_id: string | null; product_code: string | null;
  source_quote_id: string | null; source_quote_revision: number | null;
  name: string; serial_number: string; quantity: number; status: AssetStatus;
  installed_at: string | null; warranty_end_date: string | null;
  owner_id: string; owner_name: string | null; notes: string; version: number;
  created_by: string; created_at: string; updated_at: string; archived_at: string | null;
};
export type ContractDetail = Contract & { lines: ContractLine[]; assets: InstalledAsset[] };
export type CaseCategory = 'inquiry' | 'complaint' | 'defect' | 'rma' | 'billing' | 'other';
export type CasePriority = 'low' | 'normal' | 'high' | 'urgent';
export type CaseStatus = 'new' | 'triaging' | 'in_progress' | 'waiting_customer' | 'resolved' | 'closed';
export type CaseEventKind = 'created' | 'comment' | 'customer_reply' | 'internal_note' | 'status_change' | 'owner_change';
export type CaseEvent = {
  id: number; case_id: string; actor_id: string; actor_name: string | null;
  kind: CaseEventKind; body: string; old_value: string | null; new_value: string | null; created_at: string;
};
export type CaseRow = {
  id: string; case_number: string; account_id: string; account_name: string | null;
  contact_id: string | null; contact_name: string | null;
  contract_id: string | null; contract_number: string | null;
  asset_id: string | null; asset_code: string | null;
  product_id: string | null; product_code: string | null;
  subject: string; description: string; category: CaseCategory; priority: CasePriority; status: CaseStatus;
  due_at: string | null; is_overdue: boolean; resolved_at: string | null; closed_at: string | null;
  root_cause: string; corrective_action: string; action_due_date: string | null; rma_number: string;
  owner_id: string; owner_name: string | null; version: number;
  created_by: string; created_at: string; updated_at: string; archived_at: string | null;
};
export type CaseDetail = CaseRow & { events: CaseEvent[] };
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

export class ApiError extends Error {
  status: number; code?: string;
  constructor(status: number, message: string, code?: string) { super(message); this.status = status; this.code = code; }
}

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
  if (!r.ok) throw new ApiError(r.status, typeof data?.error === 'string' ? data.error : 'サーバーの応答を読み取れません。', typeof data?.code === 'string' ? data.code : undefined);
  return data as T;
}

/** True when only query keys that callers explicitly allow for live filters changed (path/archived/other keys must match). */
function canPreserveFilteredData(previousPath: string, nextPath: string, allowedKeys: readonly string[]): boolean {
  try {
    const a = new URL(previousPath, 'http://rock.local'); const b = new URL(nextPath, 'http://rock.local');
    if (a.pathname !== b.pathname || a.hash !== b.hash) return false;
    const keys = new Set([...a.searchParams.keys(), ...b.searchParams.keys()]);
    for (const key of keys) {
      if (allowedKeys.includes(key)) continue;
      if (a.searchParams.getAll(key).join('\u0000') !== b.searchParams.getAll(key).join('\u0000')) return false;
    }
    return true;
  } catch { return false; }
}

/** Loads a path, and again every 15s (unless pollMs is null) and when the tab comes back, so a manager's screen follows the reps' updates. */
export function useData<T>(path: string, options?: { pollMs?: number | null; preserveDataAcross?: readonly string[] }) {
  const pollMs = options?.pollMs === undefined ? 15_000 : options.pollMs;
  // Only these query parameters may change without clearing rows (e.g. search text or target month). Switching archives/lists always clears.
  const preserveSignature = options?.preserveDataAcross?.join('\u0000') ?? '';
  const [state, set] = useState<{ data?: T; error?: string }>({});
  const [n, bump] = useState(0);
  const reload = useCallback(() => bump((x) => x + 1), []);
  const previousPathRef = useRef<string | null>(null);
  useEffect(() => {
    const previousPath = previousPathRef.current; previousPathRef.current = path;
    set((prev) => {
      if (prev.data === undefined) return prev.error === undefined ? prev : {};
      const allowed = preserveSignature ? preserveSignature.split('\u0000') : [];
      return previousPath !== null && canPreserveFilteredData(previousPath, path, allowed) ? { data: prev.data } : {};
    });
  }, [path, preserveSignature]);
  useEffect(() => {
    const ac = new AbortController();
    let seq = 0;
    let inFlight = false;
    // Ignore both rejected and late-resolving requests from an effect cleanup or an earlier overlapping request.
    // Skip overlapping background polls so responses slower than pollMs are never starved by seq bumps.
    const load = (opts?: { background?: boolean }) => {
      if (opts?.background && inFlight) return;
      const mySeq = ++seq;
      inFlight = true;
      return api<T>('GET', path, undefined, ac.signal).then(
        (data) => { if (!ac.signal.aborted && mySeq === seq) set({ data }); },
        (e) => { if (!ac.signal.aborted && mySeq === seq && e.name !== 'AbortError') set((s) => ({ ...s, error: e.message })); },
      ).finally(() => {
        if (mySeq === seq) inFlight = false;
      });
    };
    void load();
    let t: ReturnType<typeof setInterval> | undefined;
    const seen = () => { if (!document.hidden) void load(); };
    if (pollMs !== null && pollMs > 0) {
      t = setInterval(() => { if (!document.hidden) void load({ background: true }); }, pollMs);
      document.addEventListener('visibilitychange', seen);
    }
    return () => { ac.abort(); if (t !== undefined) clearInterval(t); document.removeEventListener('visibilitychange', seen); };
  }, [path, n, pollMs]);
  return { ...state, reload, set };
}
