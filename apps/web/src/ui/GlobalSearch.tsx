import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { CloseButton, Modal, inputClass } from '@/ui/kit';

type SearchHit = { type: 'deal' | 'account' | 'contact' | 'lead'; id: string; title: string; subtitle: string };
type SearchResults = { deals: SearchHit[]; accounts: SearchHit[]; contacts: SearchHit[]; leads: SearchHit[] };
type SearchPage = 'accounts' | 'contacts' | 'leads';
const GROUPS: { key: keyof SearchResults; label: string; page?: SearchPage }[] = [
  { key: 'deals', label: '商談' },
  { key: 'accounts', label: '取引先', page: 'accounts' },
  { key: 'contacts', label: '担当者', page: 'contacts' },
  { key: 'leads', label: 'リード', page: 'leads' },
];

/** Cross-object search: uses GET /api/search (visibility + AccessKit read projection enforced on the server). */
export function GlobalSearch({ onClose, onOpenDeal, onGo }: { onClose: () => void; onOpenDeal: (id: string) => void; onGo: (page: SearchPage) => void }) {
  const [term, setTerm] = useState('');
  const [results, setResults] = useState<SearchResults | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const q = term.trim();
    setError('');
    if (!q) { setResults(null); setBusy(false); return; }
    let alive = true; setBusy(true);
    const timer = setTimeout(() => {
      api<SearchResults>('GET', '/search?q=' + encodeURIComponent(q)).then((r) => {
        if (!alive) return; setResults(r); setBusy(false);
      }, (e: Error) => { if (!alive) return; setError(e.message); setBusy(false); });
    }, 220);
    return () => { alive = false; clearTimeout(timer); };
  }, [term]);
  const total = results ? GROUPS.reduce((n, g) => n + results[g.key].length, 0) : 0;
  return (
    <Modal label="横断検索" onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">横断検索</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-4">
        <input autoFocus aria-label="検索語" value={term} onChange={(e) => setTerm(e.target.value)} maxLength={50} placeholder="商談・取引先・担当者・リードを検索" className={inputClass} />
        <p className="mt-1.5 text-xs leading-5 text-fu-muted">名前・会社名・メール・電話番号の一部で検索します。見える範囲と読める項目だけが対象です。</p>
      </div>
      <div className="max-h-[60dvh] overflow-y-auto px-5 pb-5">
        {!term.trim() && <p className="rounded-fu-md bg-fu-sunken px-3 py-2.5 text-[13px] text-fu-muted">検索語を入力してください（例: 商談名、取引先名、担当者名、メールアドレス）。</p>}
        {busy && <p role="status" className="px-1 py-2 text-[13px] text-fu-muted">検索中…</p>}
        {error && <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
        {results && !busy && !error && total === 0 && <p role="status" className="rounded-fu-md bg-fu-sunken px-3 py-2.5 text-[13px] text-fu-muted">「{term.trim()}」に該当する項目はありません。</p>}
        {results && !busy && !error && total > 0 && (
          <div className="space-y-4">
            {GROUPS.map((g) => {
              const hits = results[g.key];
              if (!hits.length) return null;
              return (
                <section key={g.key} aria-label={g.label + 'の検索結果'}>
                  <h3 className="mb-1.5 text-xs font-medium text-fu-muted">{g.label}（{hits.length}件）</h3>
                  <ul className="divide-y divide-fu-line rounded-fu-md border border-fu-line">
                    {hits.map((h) => (
                      <li key={g.key + h.id}>
                        <button type="button" className="flex w-full flex-col items-start px-3 py-2 text-left hover:bg-fu-hover focus-visible:outline-2" onClick={() => { if (g.key === 'deals') onOpenDeal(h.id); else if (g.page) onGo(g.page); }}>
                          <span className="text-[13px] font-medium text-fu-ink">{h.title}</span>
                          {h.subtitle && <span className="text-xs text-fu-muted">{h.subtitle}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
