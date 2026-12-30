import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

type AgentDraftCountsResponse = { enabled: boolean; counts: Record<string, number> };

/** Fetches open, unexpired AI-draft counts owned by the current user via a dedicated endpoint. */
export function useAgentDraftCounts(rev?: number) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api<AgentDraftCountsResponse>('GET', '/agent-drafts/counts', undefined, signal);
      if (!signal?.aborted) setCounts(res.enabled ? (res.counts ?? {}) : {});
    } catch {
      if (!signal?.aborted) setCounts({});
    }
  }, []);
  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load, rev]);
  return counts;
}
