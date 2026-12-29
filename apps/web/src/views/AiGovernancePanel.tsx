import { ShieldAlert } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type AiRoute = {
  id: string;
  routeKey: string;
  provider: string;
  endpointOrigin: string;
  zdrAttested: boolean;
  approvedBy: string;
  expiresAt: string;
  enabled: boolean;
  updatedAt: string;
};
type AiPolicy = {
  id: string;
  purpose: 'deal_summary' | 'next_action_draft' | 'email_draft' | 'qa_assistant';
  allowedFields: string[];
  allowFreeText: boolean;
  maxTokensPerReq: number;
  dailyUserTokenCap: number;
  dailyTenantTokenCap: number;
  enabled: boolean;
  updatedAt: string;
};
type AiUsage = {
  effectiveMode: 'real' | 'synthetic-only';
  presidioConfigured: boolean;
  today: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostMicroUsd: number;
    requestCount: number;
  };
  byPurpose: Array<{
    purpose: string;
    totalTokens: number;
    estimatedCostMicroUsd: number;
    requestCount: number;
  }>;
  items: Array<{
    id: string;
    userName: string | null;
    purpose: string;
    routeKey: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    estimatedCostMicroUsd: number;
    createdAt: string;
  }>;
};

const PURPOSES = ['qa_assistant', 'deal_summary', 'next_action_draft', 'email_draft'] as const;
const PURPOSE_LABEL: Record<string, string> = {
  qa_assistant: 'AI質問応答（qa_assistant）',
  deal_summary: '商談要約（deal_summary）',
  next_action_draft: '次の一手下書き（next_action_draft）',
  email_draft: 'メール下書き（email_draft）',
};

function defaultExpiryLocalInput(): string {
  const d = new Date(Date.now() + 90 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AiGovernancePanel({ say }: { say: (m: string, bad?: boolean) => void }) {
  const [tab, setTab] = useState<'routes' | 'policies' | 'usage'>('routes');
  const { data: routesData, error: routesErr, reload: reloadRoutes } = useData<{ items: AiRoute[] }>('/ai/governance/routes');
  const { data: policiesData, error: policiesErr, reload: reloadPolicies } = useData<{ items: AiPolicy[] }>('/ai/governance/policies');
  const { data: usageData, error: usageErr, reload: reloadUsage } = useData<AiUsage>('/ai/governance/usage');

  const routes = routesData?.items ?? [];
  const policies = policiesData?.items ?? [];

  // Route form
  const [routeKey, setRouteKey] = useState('');
  const [provider, setProvider] = useState('openai');
  const [endpointOrigin, setEndpointOrigin] = useState('https://api.openai.com');
  const [zdrAttested, setZdrAttested] = useState(false);
  const [expiresAt, setExpiresAt] = useState(defaultExpiryLocalInput);
  const [routeEnabled, setRouteEnabled] = useState(false);

  // Policy form
  const [purpose, setPurpose] = useState<(typeof PURPOSES)[number]>('qa_assistant');
  const [allowedFieldsText, setAllowedFieldsText] = useState('');
  const [allowFreeText, setAllowFreeText] = useState(false);
  const [maxTokensPerReq, setMaxTokensPerReq] = useState('2000');
  const [dailyUserTokenCap, setDailyUserTokenCap] = useState('20000');
  const [dailyTenantTokenCap, setDailyTenantTokenCap] = useState('200000');
  const [policyEnabled, setPolicyEnabled] = useState(false);

  const [busy, setBusy] = useState('');
  const policyInitializedRef = useRef(false);

  const loadPolicyIntoForm = (p: AiPolicy) => {
    policyInitializedRef.current = true;
    setPurpose(p.purpose);
    setAllowedFieldsText(p.allowedFields.join(', '));
    setAllowFreeText(p.allowFreeText);
    setMaxTokensPerReq(String(p.maxTokensPerReq));
    setDailyUserTokenCap(String(p.dailyUserTokenCap));
    setDailyTenantTokenCap(String(p.dailyTenantTokenCap));
    setPolicyEnabled(p.enabled);
  };

  useEffect(() => {
    if (!policiesData || policyInitializedRef.current) return;
    policyInitializedRef.current = true;
    const existing = policiesData.items.find((p) => p.purpose === purpose);
    if (existing) {
      loadPolicyIntoForm(existing);
    }
  }, [policiesData, purpose]);

  const changePurpose = (nextPurpose: (typeof PURPOSES)[number]) => {
    policyInitializedRef.current = true;
    const existing = policies.find((p) => p.purpose === nextPurpose);
    if (existing) {
      loadPolicyIntoForm(existing);
      return;
    }
    setPurpose(nextPurpose);
    setAllowedFieldsText('');
    setAllowFreeText(false);
    setMaxTokensPerReq('2000');
    setDailyUserTokenCap('20000');
    setDailyTenantTokenCap('200000');
    setPolicyEnabled(false);
  };

  const saveRoute = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('route');
    try {
      const iso = Number.isNaN(Date.parse(expiresAt)) ? expiresAt : new Date(expiresAt).toISOString();
      await api('POST', '/ai/governance/routes', {
        routeKey: routeKey.trim(),
        provider: provider.trim(),
        endpointOrigin: endpointOrigin.trim(),
        zdrAttested,
        expiresAt: iso,
        enabled: zdrAttested ? routeEnabled : false,
      });
      setRouteKey('');
      setZdrAttested(false);
      setRouteEnabled(false);
      await reloadRoutes();
      say('承認ルートを保存しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const savePolicy = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('policy');
    try {
      const allowedFields = allowedFieldsText.split(',').map((s) => s.trim()).filter(Boolean);
      await api('POST', '/ai/governance/policies', {
        purpose,
        allowedFields,
        allowFreeText,
        maxTokensPerReq: Number(maxTokensPerReq),
        dailyUserTokenCap: Number(dailyUserTokenCap),
        dailyTenantTokenCap: Number(dailyTenantTokenCap),
        enabled: policyEnabled,
      });
      await reloadPolicies();
      say('用途別 AI ポリシーを保存しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const routeStatusBadge = (r: AiRoute) => {
    const expired = Date.parse(r.expiresAt) <= Date.now();
    if (!r.enabled) return <Badge tone="plain">無効</Badge>;
    if (expired) return <Badge tone="red">期限切れ</Badge>;
    if (!r.zdrAttested) return <Badge tone="yellow">ZDR未確認</Badge>;
    return <Badge tone="green">有効</Badge>;
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={ShieldAlert}
        title="AIガバナンス管理"
        description="ADR-0006 に基づく承認ルート台帳、用途別許可リスト／トークン上限、DLP（Presidio）設定状態、および追記専用の利用台帳を管理します。management_note（上長メモ）と local_only は常に送信対象から除外されます。"
      />
      <SettingsBody>
        <Stale error={routesErr || policiesErr || usageErr} />
        <div role="tablist" aria-label="AIガバナンス管理タブ" className="mb-5 flex flex-wrap gap-2 border-b border-fu-line pb-3">
          <Button size="sm" variant={tab === 'routes' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'routes'} onClick={() => setTab('routes')}>
            承認ルート台帳（{routes.length}）
          </Button>
          <Button size="sm" variant={tab === 'policies' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'policies'} onClick={() => setTab('policies')}>
            用途別ポリシー（{policies.length}）
          </Button>
          <Button size="sm" variant={tab === 'usage' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'usage'} onClick={() => { setTab('usage'); void reloadUsage(); }}>
            利用台帳・DLP状態
          </Button>
        </div>

        {tab === 'routes' && (
          <div className="space-y-5">
            <form onSubmit={(e) => void saveRoute(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-2">
              <label className="text-xs text-fu-muted">
                ルートキー
                <input aria-label="ルートキー" value={routeKey} onChange={(e) => setRouteKey(e.target.value)} required maxLength={64} placeholder="zdr-openai-main" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
              </label>
              <label className="text-xs text-fu-muted">
                プロバイダー
                <input aria-label="プロバイダー" value={provider} onChange={(e) => { setProvider(e.target.value); setZdrAttested(false); setRouteEnabled(false); }} required maxLength={64} className={cn(inputClass, 'mt-1 w-full')} />
              </label>
              <label className="text-xs text-fu-muted">
                接続先オリジン
                <input aria-label="接続先オリジン" value={endpointOrigin} onChange={(e) => { setEndpointOrigin(e.target.value); setZdrAttested(false); setRouteEnabled(false); }} required maxLength={256} placeholder="https://api.openai.com" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
              </label>
              <label className="text-xs text-fu-muted">
                有効期限
                <input aria-label="ルート有効期限" type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} required className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
                <label className="inline-flex items-center gap-1.5 text-xs text-fu-body">
                  <input type="checkbox" aria-label="ZDR確認済み" checked={zdrAttested} onChange={(e) => { const checked = e.target.checked; setZdrAttested(checked); if (!checked) setRouteEnabled(false); }} />
                  ZDR（学習・保持なし）確認済み
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-fu-body">
                  <input type="checkbox" aria-label="ルートを有効にする" checked={zdrAttested && routeEnabled} disabled={!zdrAttested} onChange={(e) => setRouteEnabled(e.target.checked)} />
                  有効にする
                </label>
                <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)} className="ml-auto">
                  {busy === 'route' ? '保存中…' : '承認ルートを保存'}
                </Button>
              </div>
            </form>

            {!routesData ? <Loading error={routesErr} /> : routes.length === 0 ? (
              <Empty>登録された承認ルートはありません。</Empty>
            ) : (
              <div className={table.wrap}>
                <table className={cn(table.table, 'min-w-[700px]')}>
                  <thead>
                    <tr className={table.head}>
                      <th className={table.th}>ルートキー</th>
                      <th className={table.th}>接続先オリジン</th>
                      <th className={table.th}>状態</th>
                      <th className={table.th}>有効期限</th>
                    </tr>
                  </thead>
                  <tbody>
                    {routes.map((r) => (
                      <tr key={r.id} className={table.row}>
                        <td className={cn(table.td, 'font-mono text-xs font-medium')}>{r.routeKey}<span className="ml-2 font-sans text-fu-muted">({r.provider})</span></td>
                        <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{r.endpointOrigin}</td>
                        <td className={table.td}>{routeStatusBadge(r)}</td>
                        <td className={cn(table.td, 'text-xs text-fu-muted tabular-nums')}>{when(r.expiresAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'policies' && (
          <div className="space-y-5">
            <form onSubmit={(e) => void savePolicy(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-2">
              <label className="text-xs text-fu-muted">
                用途
                <select aria-label="AI用途" value={purpose} onChange={(e) => changePurpose(e.target.value as (typeof PURPOSES)[number])} className={cn(selectClass, 'mt-1 w-full')}>
                  {PURPOSES.map((p) => <option key={p} value={p}>{PURPOSE_LABEL[p]}</option>)}
                </select>
              </label>
              <label className="text-xs text-fu-muted">
                許可項目（カンマ区切り・management_note は常時除外）
                <input aria-label="許可項目" value={allowedFieldsText} onChange={(e) => setAllowedFieldsText(e.target.value)} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} />
              </label>
              <label className="text-xs text-fu-muted">
                1リクエスト上限トークン
                <input aria-label="1リクエスト上限トークン" type="number" min={1} max={32000} value={maxTokensPerReq} onChange={(e) => setMaxTokensPerReq(e.target.value)} required className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <label className="text-xs text-fu-muted">
                日次ユーザー上限トークン
                <input aria-label="日次ユーザー上限トークン" type="number" min={0} max={10000000} value={dailyUserTokenCap} onChange={(e) => setDailyUserTokenCap(e.target.value)} required className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <label className="text-xs text-fu-muted">
                日次テナント上限トークン
                <input aria-label="日次テナント上限トークン" type="number" min={0} max={100000000} value={dailyTenantTokenCap} onChange={(e) => setDailyTenantTokenCap(e.target.value)} required className={cn(inputClass, 'mt-1 w-full tabular-nums')} />
              </label>
              <div className="flex flex-wrap items-end gap-4">
                <label className="inline-flex items-center gap-1.5 text-xs text-fu-body">
                  <input type="checkbox" checked={allowFreeText} onChange={(e) => setAllowFreeText(e.target.checked)} />
                  自由記述オプトイン（DLP 必須）
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-fu-body">
                  <input type="checkbox" checked={policyEnabled} onChange={(e) => setPolicyEnabled(e.target.checked)} />
                  有効
                </label>
              </div>
              <div className="flex justify-end sm:col-span-2">
                <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy)}>
                  {busy === 'policy' ? '保存中…' : 'ポリシーを保存'}
                </Button>
              </div>
            </form>

            {!policiesData ? <Loading error={policiesErr} /> : policies.length === 0 ? (
              <Empty>登録された用途別ポリシーはありません。</Empty>
            ) : (
              <div className={table.wrap}>
                <table className={cn(table.table, 'min-w-[740px]')}>
                  <thead>
                    <tr className={table.head}>
                      <th className={table.th}>用途</th>
                      <th className={table.th}>許可項目</th>
                      <th className={table.th}>上限（Req / User / Tenant）</th>
                      <th className={table.th}>状態</th>
                      <th className={table.th}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {policies.map((p) => (
                      <tr key={p.id} className={table.row}>
                        <td className={table.td}><p className="font-medium">{PURPOSE_LABEL[p.purpose] ?? p.purpose}</p><p className="text-xs text-fu-muted">{p.allowFreeText ? '自由記述: 許可（DLP必須）' : '自由記述: 除外'}</p></td>
                        <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{p.allowedFields.join(', ') || '—'}</td>
                        <td className={cn(table.td, 'text-xs tabular-nums')}>{p.maxTokensPerReq} / {p.dailyUserTokenCap} / {p.dailyTenantTokenCap}</td>
                        <td className={table.td}><Badge tone={p.enabled ? 'green' : 'plain'}>{p.enabled ? '有効' : '無効'}</Badge></td>
                        <td className={table.td}><Button size="sm" variant="outline" onClick={() => loadPolicyIntoForm(p)}>編集</Button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'usage' && (
          !usageData ? <Loading error={usageErr} /> : (
            <div className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="rounded-fu-md border border-fu-line bg-fu-sunken p-3">
                  <p className="text-xs text-fu-muted">データモード</p>
                  <p className="mt-1 text-sm font-medium">{usageData.effectiveMode === 'real' ? '実データ（厳格）' : '合成データ専用'}</p>
                </div>
                <div className="rounded-fu-md border border-fu-line bg-fu-sunken p-3">
                  <p className="text-xs text-fu-muted">DLP（Presidio）</p>
                  <p className="mt-1"><Badge tone={usageData.presidioConfigured ? 'green' : usageData.effectiveMode === 'real' ? 'red' : 'yellow'}>{usageData.presidioConfigured ? '設定済み' : '未設定'}</Badge></p>
                </div>
                <div className="rounded-fu-md border border-fu-line bg-fu-sunken p-3">
                  <p className="text-xs text-fu-muted">本日のトークン消費</p>
                  <p className="mt-1 text-base font-medium tabular-nums">{usageData.today.totalTokens.toLocaleString()}</p>
                </div>
                <div className="rounded-fu-md border border-fu-line bg-fu-sunken p-3">
                  <p className="text-xs text-fu-muted">本日の推定コスト / 件数</p>
                  <p className="mt-1 text-sm font-medium tabular-nums">{usageData.today.estimatedCostMicroUsd.toLocaleString()} μUSD / {usageData.today.requestCount}件</p>
                </div>
              </div>

              {usageData.items.length === 0 ? (
                <Empty>利用台帳の記録はまだありません。</Empty>
              ) : (
                <div className={table.wrap}>
                  <table className={cn(table.table, 'min-w-[760px]')}>
                    <thead>
                      <tr className={table.head}>
                        <th className={table.th}>日時</th>
                        <th className={table.th}>利用者</th>
                        <th className={table.th}>用途 / ルート</th>
                        <th className={table.th}>モデル</th>
                        <th className={table.th}>トークン（入力/出力）</th>
                        <th className={table.th}>推定 μUSD</th>
                      </tr>
                    </thead>
                    <tbody>
                      {usageData.items.map((item) => (
                        <tr key={item.id} className={table.row}>
                          <td className={cn(table.td, 'text-xs text-fu-muted tabular-nums')}>{when(item.createdAt)}</td>
                          <td className={table.td}>{item.userName ?? '不明な利用者'}</td>
                          <td className={cn(table.td, 'font-mono text-xs')}>{item.purpose} / {item.routeKey}</td>
                          <td className={cn(table.td, 'font-mono text-xs text-fu-muted')}>{item.model}</td>
                          <td className={cn(table.td, 'text-xs tabular-nums')}>{item.promptTokens} / {item.completionTokens}</td>
                          <td className={cn(table.td, 'text-xs tabular-nums')}>{item.estimatedCostMicroUsd.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        )}
      </SettingsBody>
    </section>
  );
}
