import { useEffect, useState } from 'react';
import { Building2 } from 'lucide-react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';

type HierarchyResponse = {
  account: { id: string; name: string; industry: string; parentAccountId: string | null };
  parent: { id: string; name: string; industry: string } | null;
  children: { id: string; name: string; industry: string }[];
  rollup: { descendantCount: number; openCount: number; openAmount: number | null; wonCount: number; wonAmount: number | null };
};

/** Displays parent company, direct subsidiaries, and visible-deal rollup summary on an account drawer. */
export function AccountHierarchyPanel({ accountId, refreshKey }: { accountId: string; refreshKey: number }) {
  const [data, setData] = useState<HierarchyResponse | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api<HierarchyResponse>('GET', `/accounts/${accountId}/hierarchy`).then(
      (res) => { if (alive) { setData(res); setError(''); } },
      (e) => { if (alive) setError((e as Error).message); },
    );
    return () => { alive = false; };
  }, [accountId, refreshKey]);

  if (error) return <p role="alert" className="mt-3 text-xs text-fu-negative-text">{error}</p>;
  if (!data) return null;

  return (
    <div className="mt-4 rounded-fu-md border border-fu-line p-3 text-xs">
      <h3 className="flex items-center gap-1.5 text-sm font-medium"><Building2 className="size-4" />企業階層・グループ合算</h3>
      <dl className="mt-2 grid grid-cols-2 gap-2">
        <div className="rounded-fu-md bg-fu-sunken px-2.5 py-1.5">
          <dt className="text-fu-muted">親会社</dt>
          <dd className="mt-0.5 font-medium text-fu-ink">{data.parent ? data.parent.name : 'なし（ルート）'}</dd>
        </div>
        <div className="rounded-fu-md bg-fu-sunken px-2.5 py-1.5">
          <dt className="text-fu-muted">配下取引先数</dt>
          <dd className="mt-0.5 font-medium tabular-nums text-fu-ink">{data.rollup.descendantCount} 社</dd>
        </div>
        <div className="rounded-fu-md bg-fu-sunken px-2.5 py-1.5">
          <dt className="text-fu-muted">グループ進行中（閲覧可能分）</dt>
          <dd className="mt-0.5 font-medium tabular-nums text-fu-ink">{data.rollup.openCount} 件{data.rollup.openAmount !== null ? `・${money(data.rollup.openAmount)}` : ''}</dd>
        </div>
        <div className="rounded-fu-md bg-fu-sunken px-2.5 py-1.5">
          <dt className="text-fu-muted">グループ受注（閲覧可能分）</dt>
          <dd className="mt-0.5 font-medium tabular-nums text-fu-ink">{data.rollup.wonCount} 件{data.rollup.wonAmount !== null ? `・${money(data.rollup.wonAmount)}` : ''}</dd>
        </div>
      </dl>
      {data.children.length > 0 && (
        <div className="mt-2">
          <p className="text-fu-muted">直下の子会社・拠点：</p>
          <ul className="mt-1 list-inside list-disc text-fu-body">
            {data.children.map((ch) => <li key={ch.id}>{ch.name}{ch.industry ? `（${ch.industry}）` : ''}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
