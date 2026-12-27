import { Bot, Check, Copy, KeyRound, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { api, useData } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass, table } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';
import { AiAssistantSettings } from './AiAssistantSettings';
import { AiProvidersSection } from './AiProvidersSection';
import type { AiKey, CreatedKey, Overview } from './aiGatewayTypes';

const usd = (v: number | null | undefined): string => {
  if (v === null || v === undefined) return '—';
  if (v === 0) return '$0.00';
  if (Math.abs(v) < 0.01) return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(v);
};
const pctText = (v: number) => (v > 0 && v < 0.01 ? v.toFixed(4) + '%' : v.toFixed(1) + '%');
const BUDGET_LABEL: Record<string, string> = { '30d': '30日ごと', '1mo': '毎月', '7d': '7日ごと', '1d': '毎日', '90d': '90日ごと' };

export type EnvironmentPolicyStatus = {
  declaredMode: string; effectiveMode: 'synthetic-only' | 'real'; syntheticOnly: { approver: string; purpose: string; expiresAt: string } | null;
  policyStoreAvailable?: boolean;
  externalAiEnvEnabled: boolean; externalAiOverride: boolean | null; externalAiEnabled: boolean; externalAiSource: 'webui' | 'env' | 'unavailable';
  externalAiAllowed: boolean; externalAiReason: string; externalAiMessage: string | null;
  mcpEnvEnabled: boolean; mcpAllowed: boolean; mcpReason: string; mcpMessage: string | null;
  runtimeStopped: boolean; stoppedAt: string | null; updatedAt: string | null; routeClass: string; errors: string[];
};

/** Environment-level external transmission gate (ADR-0006). The kill switch is stored in Rock, independent of LiteLLM/provider state. */
export function AiPolicyPanel({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload } = useData<EnvironmentPolicyStatus>('/ai-gateway/policy', { pollMs: null });
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const toggle = async (stop: boolean) => {
    if (!window.confirm(stop ? '環境単位の緊急停止を実行しますか？全テナントのAIアシスタントのモデル呼び出しとMCP応答が即時に拒否されます。' : '環境単位の緊急停止を解除しますか？')) return;
    setBusy(stop ? 'stop' : 'resume'); setNotice('');
    try { await api('POST', stop ? '/ai-gateway/emergency-stop' : '/ai-gateway/emergency-resume'); setNotice(stop ? '環境単位の緊急停止を設定しました。' : '環境単位の緊急停止を解除しました。'); await reload(); onChanged(); }
    catch (e) { setNotice((e as Error).message); }
    finally { setBusy(''); }
  };
  const toggleExternalAi = async (enabled: boolean) => {
    if (!window.confirm(enabled
      ? '環境全体（全テナント共通）の外部AI送信を有効にしますか？合成データ専用環境での評価に限り、選択したプロバイダーへ商談・タスク等のデータが送信されます。'
      : '環境全体（全テナント共通）の外部AI送信を無効にしますか？以後、全テナントのAIアシスタントのモデル呼び出しは拒否されます。')) return;
    setBusy(enabled ? 'external-on' : 'external-off'); setNotice('');
    try { await api('PUT', '/ai-gateway/external-ai', { enabled }); setNotice(enabled ? '外部AI送信を有効にしました。' : '外部AI送信を無効にしました。'); await reload(); onChanged(); }
    catch (e) { setNotice((e as Error).message); }
    finally { setBusy(''); }
  };
  const policyErrorText = error !== undefined ? (error.trim() ? error : 'ポリシー状態を取得できませんでした。') : '';
  if (!data) return error !== undefined ? <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{policyErrorText}</p> : null;
  const reloadFailed = error !== undefined;
  const storeUnavailable = !reloadFailed && (data.policyStoreAvailable === false || data.externalAiReason === 'policy_store_unavailable' || data.mcpReason === 'policy_store_unavailable');
  if (reloadFailed) {
    return (
      <section aria-label="外部送信ポリシー" className="rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-sm font-medium"><ShieldCheck className="size-4" />外部送信ポリシー（環境ゲート）</h3>
            <p className="mt-1 text-xs leading-5 text-fu-muted">ADR-0006の環境データモード・外部AI送信の有効/無効・緊急停止です。これらの設定は環境全体（全テナント共通）に適用されます。</p>
          </div>
          <Badge tone="red">状態未確認（再取得失敗）</Badge>
        </div>
        <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{policyErrorText}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span role="alert" className="text-[11px] text-fu-negative-text">最新のポリシー状態を確認できないため切替・停止解除は実行できません。「ポリシー状態を更新」で再取得してください。</span>
          <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => { setNotice(''); void reload(); }}><RefreshCw className="size-3.5" />ポリシー状態を更新</Button>
        </div>
      </section>
    );
  }
  const externalLabel = storeUnavailable ? '取得不能（安全のため停止）' : data.externalAiAllowed ? '有効（合成データ評価）' : data.runtimeStopped ? '緊急停止中' : data.externalAiReason === 'external_ai_disabled' ? (data.externalAiSource === 'webui' ? '無効（WebUI設定）' : '無効（環境変数）') : '停止中（実データ環境または未宣言）';
  const mcpLabel = storeUnavailable ? '取得不能（安全のため停止）' : data.mcpAllowed ? '有効（合成データ評価）' : data.runtimeStopped ? '緊急停止中' : data.mcpReason === 'mcp_disabled' ? '無効（ROCK_MCP_ENABLED=false）' : '無効（実データ環境または未宣言）';
  const sourceLabel = storeUnavailable || data.externalAiSource === 'unavailable' ? '取得不能' : data.externalAiSource === 'webui' ? 'WebUI（管理者設定）' : '環境変数（既定値）';
  return (
    <section aria-label="外部送信ポリシー" className="rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-sm font-medium"><ShieldCheck className="size-4" />外部送信ポリシー（環境ゲート）</h3>
          <p className="mt-1 text-xs leading-5 text-fu-muted">ADR-0006の環境データモード・外部AI送信の有効/無効・緊急停止です。これらの設定は環境全体（全テナント共通）に適用されます。外部AI送信は管理者がここで切り替えられます（合成データ専用宣言が有効かつ緊急停止中でない環境のみ）。未宣言・期限切れの環境は実データ環境として扱われ、LiteLLM経由を含むAI呼び出しとMCPが停止します。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge tone={data.effectiveMode === 'synthetic-only' ? 'blue' : 'yellow'}>{data.effectiveMode === 'synthetic-only' ? '合成データ専用' : '実データ環境扱い'}</Badge>
          {storeUnavailable
            ? <Badge tone="red">状態取得エラー（停止中）</Badge>
            : <Badge tone={data.runtimeStopped ? 'red' : 'plain'}>{data.runtimeStopped ? '緊急停止中' : '緊急停止なし'}</Badge>}
        </div>
      </div>
      <dl className="mt-3 grid gap-2 text-xs leading-5 sm:grid-cols-2">
        <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">外部AI：</dt><dd>{externalLabel}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">MCP：</dt><dd>{mcpLabel}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">外部AIの設定元：</dt><dd>{sourceLabel}</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">経路区分：</dt><dd>{data.routeClass}（外部扱い）</dd></div>
        <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">宣言の有効期限：</dt><dd>{data.syntheticOnly ? when(data.syntheticOnly.expiresAt) : '—'}</dd></div>
      </dl>
      {data.syntheticOnly && <p className="mt-2 text-[11px] leading-5 text-fu-muted">承認者: {data.syntheticOnly.approver}／用途: {data.syntheticOnly.purpose}</p>}
      {data.errors.length > 0 && <ul role="alert" className="mt-2 list-disc rounded-fu-md bg-fu-warning-soft px-5 py-2 text-xs leading-5 text-fu-warning-text">{data.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
      {data.externalAiMessage && !data.externalAiAllowed && <p className="mt-2 rounded-fu-md bg-fu-sunken px-3 py-2 text-xs leading-5 text-fu-body">{data.externalAiMessage}</p>}
      {!storeUnavailable && notice && <p role="status" className="mt-2 text-xs text-fu-body">{notice}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {storeUnavailable ? (
          <span role="alert" className="text-[11px] text-fu-negative-text">ポリシー状態を取得できないため切替・停止解除は実行できません。DB復旧後に「ポリシー状態を更新」を実行してください。</span>
        ) : (
          <>
            {data.externalAiEnabled
              ? <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void toggleExternalAi(false)}>{busy === 'external-off' ? '無効化中…' : '外部AI送信を無効にする'}</Button>
              : data.effectiveMode === 'synthetic-only'
                ? <Button type="button" size="sm" variant="primary" disabled={Boolean(busy) || data.runtimeStopped} onClick={() => void toggleExternalAi(true)} title={data.runtimeStopped ? '緊急停止を解除してから有効にしてください' : undefined}>{busy === 'external-on' ? '有効化中…' : '外部AI送信を有効にする'}</Button>
                : <span className="text-[11px] text-fu-muted">実データ環境では外部AI送信を有効化できません</span>}
            {data.runtimeStopped ? <Button type="button" size="sm" variant="primary" disabled={Boolean(busy)} onClick={() => void toggle(false)}>{busy === 'resume' ? '解除中…' : '緊急停止を解除'}</Button> : <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void toggle(true)}>{busy === 'stop' ? '停止中…' : '環境単位の緊急停止'}</Button>}
          </>
        )}
        <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => { setNotice(''); void reload(); }}><RefreshCw className="size-3.5" />ポリシー状態を更新</Button>
        {!storeUnavailable && data.stoppedAt && <span className="text-[11px] text-fu-muted">最終停止: {when(data.stoppedAt)}</span>}
      </div>
    </section>
  );
}


/** Admin-only LiteLLM gateway settings: connection, models, virtual keys, and monthly usage/budget. */
export function AiGatewayPanel() {
  // Manual refresh only: this overview makes several upstream LiteLLM calls and stays mounted while hidden in Settings.
  const { data, error, reload } = useData<Overview>('/ai-gateway', { pollMs: null });
  const [baseUrl, setBaseUrl] = useState('');
  const [adminKey, setAdminKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [monthlyBudget, setMonthlyBudget] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);
  const [copied, setCopied] = useState(false);
  const [keyAlias, setKeyAlias] = useState('');
  const [keyModels, setKeyModels] = useState<string[]>([]);
  const [keyBudget, setKeyBudget] = useState('');
  const [keyBudgetDuration, setKeyBudgetDuration] = useState('');
  const [keyExpiresDays, setKeyExpiresDays] = useState('');
  const [keyRpm, setKeyRpm] = useState('');
  const [keyTpm, setKeyTpm] = useState('');
  const [keyError, setKeyError] = useState('');

  useEffect(() => {
    if (!data || dirty) return;
    setBaseUrl(data.settings.baseUrl || '');
    setMonthlyBudget(data.settings.monthlyBudgetUsd === null ? '' : String(data.settings.monthlyBudgetUsd));
  }, [data, dirty]);
  // Refresh only reloads; the connection badge/report is the source of truth, so no success notice is shown before a result arrives.
  const clearParentNotices = () => { setNotice(''); setActionError(''); };
  const refresh = async () => { setNotice(''); setActionError(''); await reload(); };
  const saveSettings = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setBusy('save'); setActionError(''); setNotice('');
    try {
      const body: Record<string, unknown> = { baseUrl: baseUrl.trim(), clearAdminKey: clearKey, monthlyBudgetUsd: monthlyBudget.trim() === '' ? null : Number(monthlyBudget) };
      if (adminKey.trim()) body.adminKey = adminKey.trim();
      await api('PUT', '/ai-gateway/settings', body);
      setDirty(false); setAdminKey(''); setClearKey(false); setNotice('接続設定を保存しました。'); await reload();
    } catch (e) { setActionError((e as Error).message); }
    finally { setBusy(''); }
  };
  const createKey = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setBusy('key'); setKeyError(''); setNotice(''); setActionError('');
    try {
      const body: Record<string, unknown> = { alias: keyAlias.trim() };
      if (keyModels.length) body.models = keyModels;
      if (keyBudget.trim() !== '') body.maxBudgetUsd = Number(keyBudget);
      if (keyBudgetDuration) body.budgetDuration = keyBudgetDuration;
      if (keyExpiresDays.trim() !== '') body.expiresDays = Number(keyExpiresDays);
      if (keyRpm.trim() !== '') body.rpmLimit = Number(keyRpm);
      if (keyTpm.trim() !== '') body.tpmLimit = Number(keyTpm);
      const created = await api<CreatedKey>('POST', '/ai-gateway/keys', body);
      setCreatedKey(created); setCopied(false);
      setKeyAlias(''); setKeyModels([]); setKeyBudget(''); setKeyBudgetDuration(''); setKeyExpiresDays(''); setKeyRpm(''); setKeyTpm('');
      await reload();
    } catch (e) { setKeyError((e as Error).message); }
    finally { setBusy(''); }
  };
  const revokeKey = async (k: AiKey) => {
    if (!window.confirm('仮想キー「' + k.alias + '」を失効させますか？このキーを使っているアプリはアクセスできなくなります。')) return;
    setBusy('revoke:' + k.token); setKeyError(''); setNotice(''); setActionError('');
    try {
      await api('POST', '/ai-gateway/keys/revoke', { token: k.token });
      if (createdKey?.token === k.token) setCreatedKey(null);
      setNotice('仮想キー「' + k.alias + '」を失効させました。'); await reload();
    } catch (e) { setKeyError((e as Error).message); }
    finally { setBusy(''); }
  };
  const copyKey = async () => {
    if (!createdKey) return;
    try { await navigator.clipboard.writeText(createdKey.key); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { /* clipboard permission can be unavailable; the key remains visible for manual copy */ }
  };
  const toggleModel = (name: string) => setKeyModels((prev) => prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]);
  const connected = Boolean(data?.connection.connected);
  const configured = Boolean(data?.configured);
  const models = data?.models ?? [];
  const keys = data?.keys ?? [];
  const usage = data?.usage;
  const errors = data?.errors ?? {};
  const usagePct = usage?.budgetUsedPct ?? null;
  const availableModelNames = [...new Set(models.map((m) => m.name))];

  return (
    <section className="min-w-0">
      <SettingsHeader icon={Bot} title="AIゲートウェイ" description={<>ChatGPT（OpenAI API）・OpenCodeなどのプロバイダーAPIキーをRock側に暗号化保存し、AIアシスタントのモデルとEffortを選べます。LiteLLMまたは同じHTTP契約のローカル互換APIがあれば、モデル接続・仮想キー・利用量と予算も管理できます。</>}
        actions={<Button size="sm" disabled={Boolean(busy)} onClick={() => void refresh()}><RefreshCw className="size-3.5" />状態を更新</Button>} />
      <SettingsBody>
        {error && <Stale error={error} />}
        {notice && <p role="status" className="mb-4 rounded-fu-md bg-fu-positive-soft px-3 py-2.5 text-xs text-fu-positive-text">{notice}</p>}
        {!data ? <Loading error={error} /> : (
          <div className="space-y-7">
            <AiPolicyPanel onChanged={() => { void reload(); }} />
            <AiProvidersSection providers={data.providers ?? []} reload={reload} onAction={clearParentNotices} />
            <AiAssistantSettings overview={data} reload={reload} onAction={clearParentNotices} />

            {/* 1. Connection */}
            <section aria-label="接続設定" className="grid gap-4 lg:grid-cols-[minmax(0,220px)_minmax(0,1fr)] lg:gap-8">
              <div>
                <h3 className="text-sm font-medium">LiteLLM接続</h3>
                <p className="mt-1 text-xs leading-5 text-fu-muted">LiteLLM Proxy のベースURLと管理者キー（Master Key）を設定します。ローカルで試す場合は <code className="whitespace-nowrap rounded bg-fu-sunken px-1 py-0.5 font-mono text-[11px]">pnpm ai:local</code> で互換APIを起動します。</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {!configured ? <Badge tone="plain">未設定</Badge> : connected ? <Badge tone="green">接続済み</Badge> : <Badge tone="red">接続エラー</Badge>}
                  {connected && <span className="text-xs text-fu-muted">{models.length}モデル・{typeof data.connection.latencyMs === 'number' ? data.connection.latencyMs + 'ms' : '—'}</span>}
                </div>
                <p className="mt-1.5 text-xs text-fu-muted">最終確認: {when(data.connection.checkedAt)}</p>
                {data.connection.error && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{data.connection.error}</p>}
              </div>
              <form onSubmit={(e) => void saveSettings(e)} className="space-y-4" noValidate>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs leading-5 text-fu-muted">接続先URL（ベースURL）<input aria-label="LiteLLMベースURL" type="url" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setDirty(true); }} placeholder="http://127.0.0.1:4010" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="off" spellCheck={false} required /></label>
                  <label className="text-xs leading-5 text-fu-muted">管理者キー（Master Key）<input aria-label="LiteLLM管理者キー" type="password" value={adminKey} onChange={(e) => { setAdminKey(e.target.value); setClearKey(false); setDirty(true); }} disabled={clearKey || busy === 'save'} placeholder={data.settings.hasAdminKey ? '設定済み（末尾 ' + (data.settings.adminKeyLast4 ?? '????') + '）。変更時のみ入力' : 'sk-...'} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="new-password" spellCheck={false} /></label>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs leading-5 text-fu-muted">月間予算（USD）<input aria-label="月間予算（USD）" type="number" min={0} max={1_000_000} step="0.0001" value={monthlyBudget} onChange={(e) => { setMonthlyBudget(e.target.value); setDirty(true); }} placeholder="未設定（予算上限なし）" className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                  <div className="flex flex-col justify-end">
                    <label className={cn('flex items-center gap-2 text-xs leading-5', data.settings.hasAdminKey ? 'text-fu-body' : 'text-fu-muted')}><input type="checkbox" checked={clearKey} disabled={!data.settings.hasAdminKey || busy === 'save'} onChange={(e) => { setClearKey(e.target.checked); if (e.target.checked) setAdminKey(''); setDirty(true); }} />保存済みの管理者キーを削除する</label>
                    <p className="mt-1 text-xs leading-5 text-fu-muted">{data.settings.updatedAt ? '最終更新: ' + when(data.settings.updatedAt) + (data.settings.updatedBy ? '（' + data.settings.updatedBy + '）' : '') : '接続設定はまだ保存されていません'}</p>
                  </div>
                </div>
                {actionError && <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2 text-[13px] text-fu-negative-text">{actionError}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" size="sm" variant="primary" disabled={busy === 'save'}>{busy === 'save' ? '保存中…' : '接続を保存'}</Button>
                  <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void refresh()}><RefreshCw className="size-3.5" />接続を確認</Button>
                  {dirty && <span className="text-xs text-fu-warning-text">未保存の変更があります</span>}
                </div>
              </form>
            </section>

            {!configured && (
              <section aria-label="セットアップ案内" className="rounded-fu-md border border-dashed border-fu-line-strong bg-fu-sunken/60 p-4">
                <p className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="size-4 text-fu-accent-text" />はじめに接続を保存してください</p>
                <p className="mt-1.5 text-xs leading-5 text-fu-muted">接続を保存すると、LiteLLMに登録されているモデル、発行済みの仮想キー、今月の利用量と予算がここに表示されます。ローカルで試す場合は <code className="rounded bg-fu-surface px-1 py-0.5 font-mono">pnpm ai:local</code> を起動し、接続先 <code className="rounded bg-fu-surface px-1 py-0.5 font-mono">http://127.0.0.1:4010</code> と既定の管理者キーを入力してください。</p>
              </section>
            )}

            {configured && (
              <>
                {/* 2. Models */}
                <section aria-label="モデル接続" className="border-t border-fu-line pt-6">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0"><h3 className="text-sm font-medium">モデル接続</h3><p className="mt-1 text-xs leading-5 text-fu-muted">LiteLLMに登録されているモデルです（<code>/model/info</code>）。キーの対象モデルに指定できます。</p></div>
                    <Badge tone={models.length ? 'blue' : 'plain'}>{models.length}モデル</Badge>
                  </div>
                  {errors.models ? <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{errors.models}</p> : models.length === 0 ? <div className="mt-3"><Empty>接続されているモデルはありません。</Empty></div> : (
                    <ul className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                      {models.map((m, index) => (
                        <li key={m.id + ':' + m.name + ':' + index} className="rounded-fu-md border border-fu-line bg-fu-surface px-3 py-3">
                          <div className="flex items-center justify-between gap-2"><p className="truncate font-mono text-[13px] font-medium" title={m.name}>{m.name}</p><Badge tone="plain">{m.provider}</Badge></div>
                          <p className="mt-1 truncate font-mono text-xs text-fu-muted" title={m.providerModel}>{m.providerModel}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* 3. Virtual keys */}
                <section aria-label="APIキー（仮想キー）" className="border-t border-fu-line pt-6">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0"><h3 className="flex items-center gap-1.5 text-sm font-medium"><KeyRound className="size-4" />APIキー（仮想キー）</h3><p className="mt-1 text-xs leading-5 text-fu-muted">アプリ・エージェントごとにLiteLLMの仮想キーを発行します。対象モデル・予算・有効期限はLiteLLM側で強制されます。平文のキーは発行直後に一度だけ表示されます。</p></div>
                    <Badge tone="plain"><span className="shrink-0">{keys.length}件</span></Badge>
                  </div>
                  {createdKey && (
                    <div role="status" className="mt-3 rounded-fu-md border border-fu-positive/30 bg-fu-positive-soft p-4 text-xs">
                      <p className="flex items-center gap-1.5 text-sm font-medium text-fu-positive-text"><Check className="size-4" />「{createdKey.alias}」のAPIキーを発行しました</p>
                      <p className="mt-1 text-fu-positive-text">このキーはこの画面でのみ表示されます。安全な場所に保管してください。</p>
                      <code data-created-api-key className="mt-2 block break-all rounded-fu-sm border border-fu-line bg-fu-surface px-2.5 py-2 font-mono text-xs text-fu-ink">{createdKey.key}</code>
                      <div className="mt-2 flex flex-wrap items-center gap-2"><Button size="sm" onClick={() => void copyKey()}><Copy className="size-3.5" />{copied ? 'コピーしました' : 'コピー'}</Button><Button size="sm" onClick={() => setCreatedKey(null)}>閉じる（再表示しません）</Button></div>
                    </div>
                  )}
                  {errors.keys && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{errors.keys}</p>}
                  <form onSubmit={(e) => void createKey(e)} aria-label="APIキーを発行" className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      <label className="text-xs leading-5 text-fu-muted">キーの名前<input aria-label="キーの名前" value={keyAlias} onChange={(e) => setKeyAlias(e.target.value)} required maxLength={60} placeholder="例：議事録アシスタント" className={cn(inputClass, 'mt-1 w-full')} /></label>
                      <label className="text-xs leading-5 text-fu-muted">最大予算（USD）<input aria-label="キーの最大予算（USD）" type="number" min={0} max={1_000_000} step="any" value={keyBudget} onChange={(e) => setKeyBudget(e.target.value)} placeholder="未設定（上限なし）" className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                      <label className="text-xs leading-5 text-fu-muted">予算期間<select aria-label="キーの予算期間" value={keyBudgetDuration} onChange={(e) => setKeyBudgetDuration(e.target.value)} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}><option value="">期間指定なし</option><option value="30d">30日ごと</option><option value="1mo">毎月</option><option value="7d">7日ごと</option><option value="90d">90日ごと</option></select></label>
                      <label className="text-xs leading-5 text-fu-muted">有効日数<input aria-label="キーの有効日数" type="number" min={1} max={3650} step={1} value={keyExpiresDays} onChange={(e) => setKeyExpiresDays(e.target.value)} placeholder="無期限" className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                      <label className="text-xs leading-5 text-fu-muted">RPM上限<input aria-label="キーのRPM上限" type="number" min={1} step={1} value={keyRpm} onChange={(e) => setKeyRpm(e.target.value)} placeholder="未設定" className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                      <label className="text-xs leading-5 text-fu-muted">TPM上限<input aria-label="キーのTPM上限" type="number" min={1} step={1} value={keyTpm} onChange={(e) => setKeyTpm(e.target.value)} placeholder="未設定" className={cn(inputClass, 'mt-1 w-full tabular-nums')} /></label>
                    </div>
                    <fieldset className="mt-3"><legend className="text-xs font-medium text-fu-muted">対象モデル（未選択ならすべてのモデル）</legend><div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">{availableModelNames.map((name) => <label key={name} className="flex items-center gap-2 text-[13px]"><input type="checkbox" aria-label={'対象モデル ' + name} checked={keyModels.includes(name)} onChange={() => toggleModel(name)} /><span className="font-mono text-xs">{name}</span></label>)}</div></fieldset>
                    {keyError && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{keyError}</p>}
                    <div className="mt-3 flex justify-end"><Button type="submit" size="sm" variant="primary" disabled={busy === 'key' || !keyAlias.trim()}>{busy === 'key' ? '発行中…' : 'キーを発行'}</Button></div>
                  </form>
                  {data.keysTruncated && <p role="alert" className="mt-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">キー一覧が上限（{(data.keyLimit ?? 2000).toLocaleString('ja-JP')}件）を超えています。一覧に表示されないキーはこの画面から失効できないため、LiteLLM側で管理してください。</p>}
                  {keys.length === 0 ? <div className="mt-3"><Empty>発行された仮想キーはありません。</Empty></div> : (
                    <div className={cn(table.wrap, 'mt-4')}><table className={cn(table.table, 'min-w-[760px]')}>
                      <thead><tr className={table.head}><th className={table.th}>名前・キー末尾</th><th className={table.th}>対象モデル</th><th className={table.th}>利用額 / 予算</th><th className={table.th}>有効期限</th><th className={table.th}>状態</th><th className={cn(table.th, 'text-right')}>操作</th></tr></thead>
                      <tbody>{keys.map((k) => {
                        const ratio = k.maxBudgetUsd !== null && k.maxBudgetUsd > 0 ? Math.min(100, (k.spendUsd / k.maxBudgetUsd) * 100) : null;
                        const over = k.maxBudgetUsd !== null && k.spendUsd > k.maxBudgetUsd;
                        return (
                          <tr key={k.token} className={table.row}>
                            <td className={table.td}><p className="font-medium">{k.alias}</p><p className="mt-0.5 font-mono text-xs text-fu-muted">{(k.keyPrefix.startsWith('sk-') || k.keyPrefix.includes('…') || k.keyPrefix.includes('...')) ? k.keyPrefix : '…' + k.keyPrefix}{k.rpmLimit ? ' · RPM ' + k.rpmLimit : ''}{k.tpmLimit ? ' · TPM ' + k.tpmLimit.toLocaleString() : ''}</p></td>
                            <td className={table.td}>{k.models.length === 0 ? <Badge tone="plain">すべて</Badge> : <div className="flex max-w-[220px] flex-wrap gap-1">{k.models.map((m) => <Badge key={m} tone="plain">{m}</Badge>)}</div>}</td>
                            <td className={table.td}><p className="text-xs tabular-nums"><span className={cn('font-medium', over && 'text-fu-negative-text')}>{usd(k.spendUsd)}</span>{k.maxBudgetUsd !== null ? <span className="text-fu-muted"> / {usd(k.maxBudgetUsd)}{k.budgetDuration ? '（' + (BUDGET_LABEL[k.budgetDuration] ?? k.budgetDuration) + '）' : ''}</span> : <span className="text-fu-muted"> / 上限なし</span>}</p>{ratio !== null && <div className="mt-1.5 h-1.5 w-28 overflow-hidden rounded-full bg-fu-selected" aria-hidden="true"><div className={cn('h-full rounded-full', over ? 'bg-fu-negative' : ratio >= 80 ? 'bg-fu-warning' : 'bg-fu-series-2')} style={{ width: ratio + '%' }} /></div>}</td>
                            <td className={cn(table.td, 'whitespace-nowrap text-xs tabular-nums')}>{k.expiresAt ? when(k.expiresAt) : '無期限'}</td>
                            <td className={table.td}><Badge tone={k.status === 'active' ? 'green' : k.status === 'blocked' ? 'red' : 'plain'}>{k.status === 'active' ? '有効' : k.status === 'blocked' ? 'ブロック中' : '期限切れ'}</Badge></td>
                            <td className={cn(table.td, 'text-right whitespace-nowrap')}><Button size="sm" disabled={busy === 'revoke:' + k.token} onClick={() => void revokeKey(k)}><Trash2 className="size-3.5" />{busy === 'revoke:' + k.token ? '失効中…' : '失効'}</Button></td>
                          </tr>
                        );
                      })}</tbody>
                    </table></div>
                  )}
                </section>

                {/* 4. Usage & budget */}
                <section aria-label="利用量と予算" className="border-t border-fu-line pt-6">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0"><h3 className="text-sm font-medium">利用量と予算</h3><p className="mt-1 text-xs leading-5 text-fu-muted">今月（UTC）のLiteLLM利用ログを集計しています。月間予算はRock側の設定、キーごとの予算はLiteLLM側で管理します。</p></div>
                    <Badge tone={usage?.overBudget ? 'red' : 'plain'}>{usage?.periodStart ? usage.periodStart.slice(0, 10) + ' 〜 ' + usage.periodEnd.slice(0, 10) : '今月'}</Badge>
                  </div>
                  {errors.usage && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{errors.usage}</p>}
                  {usage?.truncated && <p role="alert" className="mt-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">利用ログが上限（{(usage.logLimit ?? 2000).toLocaleString('ja-JP')}件）を超えたため、回数・トークン・直近ログは直近{(usage.logLimit ?? 2000).toLocaleString('ja-JP')}件の集計です。{usage.budgetReliable === false ? ' 日別集計も取得できなかったため、月間予算の残額・消化率は算出できません。' : ' 利用額と予算はLiteLLMの日別集計から全件を反映しています。'}{usage.requestsCapped ? ' リクエスト数は上流の上限で打ち切られた件数です。' : ''}</p>}
                  {usage?.requestsCapped && !usage.truncated && <p role="alert" className="mt-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs leading-5 text-fu-warning-text">リクエスト数は上流の上限で打ち切られた件数です。</p>}
                  {usage && (
                    <>
                      <dl className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                        <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3.5 py-3"><dt className="text-xs text-fu-muted">{usage.budgetReliable === false ? '今月の利用額（取得分のみ）' : '今月の利用額'}</dt><dd className="mt-1 text-xl font-medium tabular-nums">{usd(usage.totalSpendUsd)}</dd><p className="mt-1 text-xs text-fu-muted">リクエスト {usage.totalRequests}件{usage.requestsCapped ? '（上限到達）' : ''}</p></div>
                        <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3.5 py-3"><dt className="text-xs text-fu-muted">月間予算</dt><dd className="mt-1 text-xl font-medium tabular-nums">{usage.monthlyBudgetUsd === null ? '未設定' : usd(usage.monthlyBudgetUsd)}</dd><p className="mt-1 text-xs text-fu-muted">{usage.monthlyBudgetUsd === null ? '接続設定で設定できます' : usage.budgetReliable === false ? '日別集計を取得できないため判定できません' : usage.overBudget ? '予算を超過しています' : '残り ' + usd(usage.budgetRemainingUsd)}</p></div>
                        <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3.5 py-3"><dt className="text-xs text-fu-muted">予算消化率</dt><dd className="mt-1 flex items-center gap-2 text-xl font-medium tabular-nums">{usage.budgetReliable === false && usage.monthlyBudgetUsd !== null ? '算出不可' : usage.budgetUsedPct === null ? '—' : pctText(usage.budgetUsedPct)}{usage.overBudget && <Badge tone="red">超過</Badge>}</dd><div className="mt-2 h-1.5 overflow-hidden rounded-full bg-fu-selected" aria-hidden="true"><div className={cn('h-full rounded-full', usage.overBudget || (usagePct ?? 0) >= 80 ? 'bg-fu-negative' : 'bg-fu-series-2')} style={{ width: Math.min(100, Math.max(0, usagePct ?? 0)) + '%' }} /></div></div>
                        <div className="rounded-fu-md border border-fu-line bg-fu-sunken px-3.5 py-3"><dt className="text-xs text-fu-muted">トークン数</dt><dd className="mt-1 text-xl font-medium tabular-nums">{usage.totalTokens.toLocaleString('ja-JP')}</dd><p className="mt-1 text-xs text-fu-muted">入力 {usage.promptTokens.toLocaleString('ja-JP')} / 出力 {usage.completionTokens.toLocaleString('ja-JP')}</p></div>
                      </dl>
                      {(usage.byModel.length > 0 || usage.byKey.length > 0) && (
                        <div className="mt-4 grid gap-4 lg:grid-cols-2">
                          <div><h4 className="mb-2 text-xs font-medium text-fu-muted">モデル別</h4>{usage.byModel.length === 0 ? <Empty>データはありません。</Empty> : <div className={table.wrap}><table className={cn(table.table, 'min-w-[360px]')}><thead><tr className={table.head}><th className={table.th}>モデル</th><th className={cn(table.th, 'text-right')}>回数</th><th className={cn(table.th, 'text-right')}>利用額</th><th className={cn(table.th, 'text-right')}>トークン</th></tr></thead><tbody>{usage.byModel.map((m) => <tr key={m.model} className="border-t border-fu-line"><td className={cn(table.td, 'py-2 font-mono text-xs')}>{m.model}</td><td className={cn(table.td, 'py-2 text-right tabular-nums')}>{m.requests}</td><td className={cn(table.td, 'py-2 text-right font-medium tabular-nums')}>{usd(m.spendUsd)}</td><td className={cn(table.td, 'py-2 text-right tabular-nums')}>{m.tokens.toLocaleString('ja-JP')}</td></tr>)}</tbody></table></div>}</div>
                          <div><h4 className="mb-2 text-xs font-medium text-fu-muted">キー別</h4>{usage.byKey.length === 0 ? <Empty>データはありません。</Empty> : <div className={table.wrap}><table className={cn(table.table, 'min-w-[360px]')}><thead><tr className={table.head}><th className={table.th}>キー</th><th className={cn(table.th, 'text-right')}>回数</th><th className={cn(table.th, 'text-right')}>利用額</th><th className={cn(table.th, 'text-right')}>トークン</th></tr></thead><tbody>{usage.byKey.map((k) => <tr key={k.token || k.alias} className="border-t border-fu-line"><td className={cn(table.td, 'py-2')}>{k.alias}</td><td className={cn(table.td, 'py-2 text-right tabular-nums')}>{k.requests}</td><td className={cn(table.td, 'py-2 text-right font-medium tabular-nums')}>{usd(k.spendUsd)}</td><td className={cn(table.td, 'py-2 text-right tabular-nums')}>{k.tokens.toLocaleString('ja-JP')}</td></tr>)}</tbody></table></div>}</div>
                        </div>
                      )}
                      <div className="mt-5"><h4 className="mb-2 text-xs font-medium text-fu-muted">最近の利用ログ（最大10件）</h4>{usage.logs.length === 0 ? <Empty>今月の利用ログはまだありません。</Empty> : (
                        <div className={table.wrap}><table className={cn(table.table, 'min-w-[620px]')}><thead><tr className={table.head}><th className={table.th}>日時</th><th className={table.th}>モデル</th><th className={table.th}>キー</th><th className={cn(table.th, 'text-right')}>トークン</th><th className={cn(table.th, 'text-right')}>利用額</th></tr></thead><tbody>{usage.logs.slice(0, 10).map((l) => <tr key={l.id} className="border-t border-fu-line"><td className={cn(table.td, 'py-2 whitespace-nowrap text-xs text-fu-muted')}>{when(l.createdAt)}</td><td className={cn(table.td, 'py-2 font-mono text-xs')}>{l.model}</td><td className={cn(table.td, 'py-2 text-xs')}>{l.keyAlias}</td><td className={cn(table.td, 'py-2 text-right tabular-nums')}>{l.tokens.toLocaleString('ja-JP')}</td><td className={cn(table.td, 'py-2 text-right font-medium tabular-nums')}>{usd(l.spendUsd)}</td></tr>)}</tbody></table></div>
                      )}</div>
                    </>
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
