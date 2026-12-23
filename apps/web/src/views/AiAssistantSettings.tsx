import { RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, selectClass } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { EFFORT_LABELS, type AiAssistant, type AiProvider, type Overview } from './aiGatewayTypes';

const LEGACY_EFFORT_OPTIONS = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function preferredModelId(models: AiProvider['models']): string {
  return (models.find((m) => m.efforts.length > 0) ?? models[0])?.id ?? '';
}
type Props = { overview: Overview; reload: () => unknown; onAction?: () => void };

/** Admin assistant settings: choose a Rock-managed provider connection + model + Effort, or the legacy LiteLLM virtual-key route. */
export function AiAssistantSettings({ overview, reload, onAction }: Props) {
  const { providers, assistant, configured: gatewayConfigured, models: allModels } = overview;
  const [route, setRoute] = useState<'provider' | 'litellm' | null>(null);
  const [providerId, setProviderId] = useState('');
  const [providerModel, setProviderModel] = useState('');
  const [providerEffort, setProviderEffort] = useState('auto');
  const [legacyModel, setLegacyModel] = useState('');
  const [legacyEffort, setLegacyEffort] = useState('auto');
  const [busy, setBusy] = useState('');
  const [assistantError, setAssistantError] = useState('');
  const [assistantNotice, setAssistantNotice] = useState('');
  const [assistantNoticeTone, setAssistantNoticeTone] = useState<'success' | 'warning'>('success');
  const legacyModelNames = [...new Set(allModels.map((m) => m.name))];

  const assistantSignature = [assistant.route, assistant.providerId, assistant.model, assistant.effort, assistant.configured].join('\u001f');
  useEffect(() => {
    if (!gatewayConfigured && route === 'litellm') setRoute(null);
  }, [gatewayConfigured, route]);
  useEffect(() => {
    if (providers.length === 0) { setProviderId(''); return; }
    setProviderId((prev) => {
      if (prev && providers.some((p) => p.id === prev)) return prev;
      if (assistant.route === 'provider' && assistant.providerId && providers.some((p) => p.id === assistant.providerId)) return assistant.providerId;
      return providers[0].id;
    });
  }, [providers, assistant.route, assistant.providerId]);
  useEffect(() => {
    const list = providers.find((p) => p.id === providerId)?.models ?? [];
    setProviderModel((prev) => {
      if (prev && list.some((m) => m.id === prev)) return prev;
      if (assistant.route === 'provider' && assistant.providerId === providerId && assistant.model && list.some((m) => m.id === assistant.model)) return assistant.model;
      return preferredModelId(list);
    });
  }, [providerId, providers, assistant.route, assistant.providerId, assistant.model]);
  useEffect(() => {
    const model = providers.find((p) => p.id === providerId)?.models.find((m) => m.id === providerModel);
    const allowed = ['auto', ...(model?.efforts ?? [])];
    setProviderEffort((prev) => {
      if (allowed.includes(prev)) return prev;
      if (assistant.route === 'provider' && assistant.providerId === providerId && assistant.model === providerModel && (assistant.effort == null || allowed.includes(assistant.effort))) return assistant.effort ?? 'auto';
      return 'auto';
    });
  }, [providerId, providerModel, providers, assistant.route, assistant.providerId, assistant.model, assistant.effort]);
  useEffect(() => {
    setLegacyModel((prev) => {
      if (prev && legacyModelNames.includes(prev)) return prev;
      if (assistant.route === 'litellm' && assistant.model && legacyModelNames.includes(assistant.model)) return assistant.model;
      return legacyModelNames[0] ?? '';
    });
  }, [allModels, assistant.route, assistant.model]);
  // Apply saved assistant selections only when the saved configuration itself changes; sibling overview reloads must not clobber unsaved edits.
  useEffect(() => {
    if (assistant.route === 'provider' && assistant.providerId) {
      const p = providers.find((x) => x.id === assistant.providerId);
      if (!p) return;
      setProviderId(p.id);
      if (assistant.model && p.models.some((m) => m.id === assistant.model)) {
        setProviderModel(assistant.model);
        const allowed = ['auto', ...(p.models.find((m) => m.id === assistant.model)?.efforts ?? [])];
        setProviderEffort(assistant.effort && allowed.includes(assistant.effort) ? assistant.effort : 'auto');
      }
    } else if (assistant.route === 'litellm' && assistant.model) {
      setLegacyModel(assistant.model);
      setLegacyEffort(assistant.effort ?? 'auto');
    }
  }, [assistantSignature]);
  const preferredRoute: 'provider' | 'litellm' = route ?? assistant.route ?? (providers.length > 0 ? 'provider' : gatewayConfigured ? 'litellm' : 'provider');
  const effectiveRoute: 'provider' | 'litellm' = preferredRoute === 'litellm' && !gatewayConfigured ? 'provider' : preferredRoute;

  const clearMessages = () => { setAssistantError(''); setAssistantNotice(''); onAction?.(); };
  const switchRoute = (next: 'provider' | 'litellm') => {
    if (next === 'litellm' && !gatewayConfigured) return;
    clearMessages(); setRoute(next);
  };

  const selectedProvider: AiProvider | null = providers.find((p) => p.id === providerId) ?? null;
  const selectedModel = selectedProvider?.models.find((m) => m.id === providerModel) ?? null;
  const configuredHere = Boolean(assistant.configured && assistant.route === 'provider' && assistant.providerId === selectedProvider?.id && assistant.model === selectedModel?.id);
  const providerEffortValid = providerEffort === 'auto' || Boolean(selectedModel?.efforts.includes(providerEffort));
  const providerDirty = !configuredHere || (assistant.effort ?? null) !== (providerEffort === 'auto' ? null : providerEffort);
  const providerSaveDisabled = Boolean(busy) || !selectedProvider || !selectedModel || !providerEffortValid || !providerDirty;
  const providerEffortBase = selectedModel ? ['auto', ...selectedModel.efforts] : ['auto'];
  const providerEffortChoices = providerEffortBase.includes(providerEffort) ? providerEffortBase : [providerEffort, ...providerEffortBase];
  const legacyEffortValue = legacyEffort === 'auto' ? null : legacyEffort;
  const legacyUnchanged = Boolean(assistant.route === 'litellm' && assistant.available && assistant.model === legacyModel && (assistant.effort ?? null) === legacyEffortValue);

  const saveProviderAssistant = async () => {
    if (providerSaveDisabled || !selectedProvider || !selectedModel) return;
    clearMessages(); setBusy('assistant');
    try {
      const res = await api<{ assistant: AiAssistant; oldKeyRevoked: boolean | null }>('PUT', '/ai-gateway/assistant', { route: 'provider', providerId: selectedProvider.id, model: selectedModel.id, effort: providerEffort === 'auto' ? null : providerEffort });
      setRoute(null);
      setAssistantNoticeTone(res.oldKeyRevoked === false ? 'warning' : 'success');
      setAssistantNotice(res.oldKeyRevoked === false ? '設定は保存しましたが、以前のLiteLLM用仮想キーの失効に失敗しました。LiteLLMのキー一覧で旧キーを確認してください。' : 'AIアシスタントの設定を保存しました。');
      await reload();
    } catch (e) { setAssistantError((e as Error).message); }
    finally { setBusy(''); }
  };
  const saveLegacyAssistant = async () => {
    if (!legacyModel || !legacyModelNames.includes(legacyModel)) return;
    clearMessages(); setBusy('assistant');
    try {
      const res = await api<{ assistant: AiAssistant; oldKeyRevoked: boolean | null }>('PUT', '/ai-gateway/assistant', { model: legacyModel, effort: legacyEffortValue });
      setRoute(null);
      setAssistantNoticeTone(res.oldKeyRevoked === false ? 'warning' : 'success');
      setAssistantNotice(res.oldKeyRevoked === false ? '設定は保存しましたが、旧仮想キーの失効に失敗しました。LiteLLMのキー一覧で旧キーを確認してください。' : 'AIアシスタントの設定を保存しました。');
      await reload();
    } catch (e) { setAssistantError((e as Error).message); }
    finally { setBusy(''); }
  };
  const rotateLegacyAssistant = async () => {
    if (!legacyModel || !legacyModelNames.includes(legacyModel)) return;
    if (!window.confirm('Rock専用の仮想キーを再発行しますか？現在のキーは失効し、実行中のAIアシスタントのリクエストは完了できなくなります。')) return;
    clearMessages(); setBusy('rotate');
    try {
      const res = await api<{ assistant: AiAssistant; oldKeyRevoked: boolean | null }>('PUT', '/ai-gateway/assistant', { model: legacyModel, effort: legacyEffortValue, rotate: true });
      setRoute(null);
      setAssistantNoticeTone(res.oldKeyRevoked === false ? 'warning' : 'success');
      setAssistantNotice(res.oldKeyRevoked === false ? '仮想キーを再発行しましたが、旧キーの失効に失敗しました。LiteLLMのキー一覧で旧キーを確認してください。' : 'Rock専用の仮想キーを再発行しました。');
      await reload();
    } catch (e) { setAssistantError((e as Error).message); }
    finally { setBusy(''); }
  };
  const disableAssistant = async () => {
    if (busy || !assistant.configured) return;
    const wasProvider = assistant.route === 'provider';
    if (!window.confirm(wasProvider ? 'AIアシスタントを無効化しますか？プロバイダー接続とAPIキーは残ります。' : 'AIアシスタントを無効化し、Rock専用の仮想キーを失効させますか？')) return;
    clearMessages(); setBusy('disable');
    try {
      await api('DELETE', '/ai-gateway/assistant');
      setRoute(null); setAssistantNoticeTone('success');
      setAssistantNotice(wasProvider ? 'AIアシスタントを無効化しました。' : 'AIアシスタントを無効化し、仮想キーを失効させました。');
      await reload();
    } catch (e) { setAssistantError((e as Error).message); }
    finally { setBusy(''); }
  };

  return (
    <section aria-label="AIアシスタント設定" className="border-t border-fu-line pt-6">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-sm font-medium"><Sparkles className="size-4" />AIアシスタント（Rock内）</h3>
          <p className="mt-1 text-xs leading-5 text-fu-muted">プロバイダー接続を選んでモデルとEffortを設定すると、読み取り専用のAIアシスタントを有効にできます。LiteLLMゲートウェイ経由の設定も引き続き利用できます。</p>
        </div>
        {assistant.configured ? (assistant.available ? <Badge tone="green">有効</Badge> : <Badge tone="red">利用不可</Badge>) : <Badge tone="plain">未設定</Badge>}
      </div>
      {assistant.error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2.5 text-xs leading-5 text-fu-negative-text">{assistant.error}</p>}
      {assistant.configured && assistant.route === 'litellm' && !gatewayConfigured && (
        <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-warning-soft px-3 py-2.5 text-xs leading-5 text-fu-warning-text">
          <p>LiteLLM接続が未設定のため、現在のLiteLLM経由のAIアシスタント設定は利用できません。無効化してから再設定してください。</p>
          <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void disableAssistant()}><Trash2 className="size-3.5" />{busy === 'disable' ? '無効化中…' : '無効化'}</Button>
        </div>
      )}

      <div className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4">
        <div role="group" aria-label="AIアシスタントの接続方法" className="inline-flex flex-wrap rounded-fu-md border border-fu-line bg-fu-surface p-1">
          <button type="button" aria-pressed={effectiveRoute === 'provider'} disabled={Boolean(busy)} onClick={() => switchRoute('provider')} className={cn('rounded-fu-sm px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50', effectiveRoute === 'provider' ? 'bg-fu-selected text-fu-ink' : 'text-fu-muted hover:text-fu-body')}>プロバイダー接続</button>
          <button type="button" aria-pressed={effectiveRoute === 'litellm'} disabled={Boolean(busy) || !gatewayConfigured} title={!gatewayConfigured ? '先にLiteLLM接続を保存してください' : undefined} onClick={() => switchRoute('litellm')} className={cn('rounded-fu-sm px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50', effectiveRoute === 'litellm' ? 'bg-fu-selected text-fu-ink' : 'text-fu-muted hover:text-fu-body')}>LiteLLMゲートウェイ{!gatewayConfigured && '（未設定）'}</button>
        </div>

        {effectiveRoute === 'provider' && (
          <div className="mt-4">
            {providers.length === 0 ? (
              <Empty>プロバイダー接続がまだありません。上の「AIプロバイダー接続」からChatGPTやOpenCodeのAPIキーを登録すると、モデルとEffortを選んでアシスタントを有効化できます。</Empty>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <label className="min-w-0 text-xs leading-5 text-fu-muted">接続先プロバイダー
                    <select aria-label="AIアシスタントのプロバイダー" value={providerId} onChange={(e) => { clearMessages(); const nextId = e.target.value; setProviderId(nextId); const list = providers.find((x) => x.id === nextId)?.models ?? []; let nextModel = preferredModelId(list); if (assistant.route === 'provider' && assistant.providerId === nextId && assistant.model && list.some((m) => m.id === assistant.model)) nextModel = assistant.model; setProviderModel(nextModel); const allowed = ['auto', ...(list.find((m) => m.id === nextModel)?.efforts ?? [])]; setProviderEffort(assistant.route === 'provider' && assistant.providerId === nextId && assistant.model === nextModel && assistant.effort && allowed.includes(assistant.effort) ? assistant.effort : 'auto'); }} disabled={Boolean(busy)} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                      {providers.map((p) => <option key={p.id} value={p.id}>{p.label}（{p.keyLast4 ? '…' + p.keyLast4 : 'キー未設定'}）</option>)}
                    </select>
                  </label>
                  <label className="min-w-0 text-xs leading-5 text-fu-muted">アシスタントに使うモデル
                    <select aria-label="AIアシスタントのモデル" value={providerModel} onChange={(e) => { clearMessages(); const nextModel = e.target.value; setProviderModel(nextModel); const allowed = ['auto', ...(selectedProvider?.models.find((m) => m.id === nextModel)?.efforts ?? [])]; setProviderEffort((prev) => allowed.includes(prev) ? prev : 'auto'); }} disabled={Boolean(busy) || !selectedProvider || selectedProvider.models.length === 0} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                      {!selectedProvider || selectedProvider.models.length === 0 ? <option value="">利用できるモデルがありません</option> : selectedProvider.models.map((m) => <option key={m.id} value={m.id}>{m.name !== m.id ? m.name + '（' + m.id + '）' : m.id}</option>)}
                    </select>
                  </label>
                  <label className="min-w-0 text-xs leading-5 text-fu-muted">Effort（推論の深さ）
                    <select aria-label="AIアシスタントのEffort" value={providerEffort} onChange={(e) => { clearMessages(); setProviderEffort(e.target.value); }} disabled={Boolean(busy) || !selectedModel} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                      {providerEffortChoices.map((v) => <option key={v} value={v}>{v === 'auto' ? 'おまかせ（送信しない）' : (EFFORT_LABELS[v] ?? v) + (!selectedModel?.efforts.includes(v) && v !== 'auto' ? '（このモデルでは利用不可）' : '')}</option>)}
                    </select>
                  </label>
                </div>
                <p className="mt-2 text-[11px] leading-5 text-fu-muted">
                  {selectedModel && selectedModel.efforts.length === 0 ? 'このモデルはEffortの指定に対応していないため、「おまかせ」のみ利用できます。' : selectedProvider?.provider === 'openai' && selectedModel ? 'OpenAIの推論対応モデルではResponses APIの reasoning.effort として送信されます。「おまかせ」では reasoning を送信しません。' : 'Effortを選ぶと、プロバイダーへのリクエストに reasoning_effort として送信されます。「おまかせ」では送信しません。'}
                  {selectedProvider && selectedModel && <span> 接続先: <code className="break-all font-mono">{selectedProvider.baseUrl}</code></span>}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="primary" disabled={providerSaveDisabled} onClick={() => void saveProviderAssistant()}>
                    {busy === 'assistant' ? '保存中…' : configuredHere ? '設定を保存' : assistant.configured ? '設定を保存' : 'アシスタントを有効化'}
                  </Button>
                  {assistant.configured && assistant.route === 'provider' && <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void disableAssistant()}><Trash2 className="size-3.5" />{busy === 'disable' ? '無効化中…' : '無効化'}</Button>}
                </div>
              </>
            )}
          </div>
        )}

        {effectiveRoute === 'litellm' && gatewayConfigured && (
          <div className="mt-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_190px]">
              <label className="min-w-0 text-xs leading-5 text-fu-muted">アシスタントに使うモデル
                <select aria-label="AIアシスタントのモデル" value={legacyModel} onChange={(e) => { clearMessages(); setLegacyModel(e.target.value); }} disabled={Boolean(busy) || legacyModelNames.length === 0} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                  {assistant.route === 'litellm' && assistant.model && !legacyModelNames.includes(assistant.model) && <option value={assistant.model}>{assistant.model}（現在のモデル一覧にありません）</option>}
                  {legacyModelNames.length === 0 && assistant.route !== 'litellm' ? <option value="">利用できるモデルがありません</option> : legacyModelNames.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              <label className="min-w-0 text-xs leading-5 text-fu-muted">Effort（推論の深さ）
                <select aria-label="AIアシスタントのEffort" value={legacyEffort} onChange={(e) => { clearMessages(); setLegacyEffort(e.target.value); }} disabled={Boolean(busy)} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                  {LEGACY_EFFORT_OPTIONS.map((v) => <option key={v} value={v}>{v === 'auto' ? 'おまかせ（送信しない）' : (EFFORT_LABELS[v] ?? v)}</option>)}
                </select>
              </label>
            </div>
            <p className="mt-2 text-[11px] leading-5 text-fu-muted">Effortを選ぶと、LiteLLMへのリクエストに reasoning_effort として送信されます。「おまかせ」では送信しません。未対応モデルでは「おまかせ」を選んでください。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="primary" disabled={Boolean(busy) || !legacyModel || !legacyModelNames.includes(legacyModel) || legacyUnchanged} onClick={() => void saveLegacyAssistant()}>
                {busy === 'assistant' ? '保存中…' : assistant.configured ? '設定を保存' : 'アシスタントを有効化'}
              </Button>
              {assistant.route === 'litellm' && assistant.configured && <Button type="button" size="sm" disabled={Boolean(busy) || !legacyModel || !legacyModelNames.includes(legacyModel)} onClick={() => void rotateLegacyAssistant()}><RefreshCw className="size-3.5" />{busy === 'rotate' ? '再発行中…' : 'キーを再発行'}</Button>}
              {assistant.route === 'litellm' && assistant.configured && <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void disableAssistant()}><Trash2 className="size-3.5" />{busy === 'disable' ? '無効化中…' : '無効化'}</Button>}
            </div>
          </div>
        )}

        {assistant.configured && (
          <dl className="mt-3 flex min-w-0 flex-wrap gap-x-5 gap-y-1.5 text-xs leading-5 text-fu-muted">
            {assistant.route === 'provider' && assistant.providerLabel && <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">接続先</dt><dd className="text-fu-body">{assistant.providerLabel}</dd></div>}
            {assistant.model && <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">使用モデル</dt><dd className="break-all font-mono text-fu-body">{assistant.model}</dd></div>}
            <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">Effort</dt><dd className="text-fu-body">{assistant.effort ? (EFFORT_LABELS[assistant.effort] ?? assistant.effort) : 'おまかせ（送信しない）'}</dd></div>
            {assistant.route === 'provider' ? (
              <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">APIキー末尾</dt><dd className="font-mono text-fu-body">…{assistant.keyLast4 ?? '????'}</dd></div>
            ) : (
              <>
                <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">仮想キー末尾</dt><dd className="font-mono text-fu-body">…{assistant.keyLast4 ?? '????'}</dd></div>
                {assistant.keyAlias && <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">LiteLLM上の名前</dt><dd className="break-all font-mono text-fu-body">{assistant.keyAlias}</dd></div>}
              </>
            )}
            {assistant.updatedAt && <div className="flex min-w-0 gap-1.5"><dt className="shrink-0">最終更新</dt><dd className="text-fu-body">{when(assistant.updatedAt)}{assistant.updatedBy ? '（' + assistant.updatedBy + '）' : ''}</dd></div>}
          </dl>
        )}
        {assistantNotice && <p role={assistantNoticeTone === 'warning' ? 'alert' : 'status'} className={cn('mt-3 rounded-fu-md px-3 py-2 text-xs leading-5', assistantNoticeTone === 'warning' ? 'bg-fu-warning-soft text-fu-warning-text' : 'bg-fu-positive-soft text-fu-positive-text')}>{assistantNotice}</p>}
        {assistantError && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{assistantError}</p>}
        <p className="mt-3 text-xs leading-5 text-fu-muted">
          {effectiveRoute === 'provider'
            ? '選択したプロバイダーのAPIキーはRockサーバー内で復号し、このAIアシスタントのリクエスト先へだけ送信します。キーの平文を画面に表示したり、会話履歴と一緒に保存したりすることはありません。'
            : 'Rock専用キーの平文は画面に表示されず、発行後に一度だけ暗号化して保存します。通常の仮想キー一覧にも表示されます。ゲートウェイの接続先オリジンや管理者キーを変更・削除すると、この設定と専用キーは自動的に失効します。モデルやEffortを変更して保存すると、新しい設定用のキーへ切り替わります。'}
        </p>
      </div>
    </section>
  );
}
