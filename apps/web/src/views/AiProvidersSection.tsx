import { KeyRound, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { Badge, Button, Empty, inputClass, selectClass } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { PROVIDER_KIND_LABELS, type AiProvider, type ProviderKind } from './aiGatewayTypes';

const PRESETS: { kind: ProviderKind; defaultLabel: string; defaultBaseUrl: string; keyPlaceholder: string; help: string }[] = [
  { kind: 'openai', defaultLabel: 'ChatGPT（OpenAI API）', defaultBaseUrl: 'https://api.openai.com/v1', keyPlaceholder: 'sk-...', help: 'OpenAI PlatformのAPIキーを入力します。ChatGPTのサブスクリプションではなく、APIの利用枠が使われます。' },
  { kind: 'opencode', defaultLabel: 'OpenCode API', defaultBaseUrl: 'https://opencode.ai/inference', keyPlaceholder: 'oc_sk_...', help: 'OpenCode ConsoleのAPIキーと従量課金プラン用の接続先ルートです。Goプランの場合は「OpenCode Go」を選んでください。' },
  { kind: 'opencode_go', defaultLabel: 'OpenCode Go', defaultBaseUrl: 'https://opencode.ai/inference/go', keyPlaceholder: 'oc_sk_...', help: 'OpenCode Goプラン用の接続先ルートです。GoのAPIキーはワークスペースのGo契約に紐づきます。' },
  { kind: 'custom', defaultLabel: 'OpenAI互換API', defaultBaseUrl: '', keyPlaceholder: 'APIキー', help: 'OpenAI互換の GET /models と POST /chat/completions を提供するAPIです。ベースURLは /v1 まで含めて入力してください。' },
];

type Props = { providers: AiProvider[]; reload: () => unknown; onAction?: () => void };

/** Encrypted provider credential management (ChatGPT/OpenAI API, OpenCode, OpenCode Go, generic OpenAI-compatible). */
export function AiProvidersSection({ providers, reload, onAction }: Props) {
  const [kind, setKind] = useState<ProviderKind>('openai');
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState(PRESETS[0].defaultBaseUrl);
  const [apiKey, setApiKey] = useState('');
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editKey, setEditKey] = useState('');
  const [editError, setEditError] = useState('');
  const preset = PRESETS.find((p) => p.kind === kind) ?? PRESETS[0];

  const changeKind = (next: ProviderKind) => {
    setKind(next); const p = PRESETS.find((x) => x.kind === next) ?? PRESETS[0];
    setBaseUrl(p.defaultBaseUrl); setLabel(''); setApiKey(''); setProjectId(''); setError(''); setNotice('');
  };
  const createProvider = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (busy) return;
    setError(''); setNotice(''); onAction?.();
    if (!apiKey.trim()) { setError('APIキーを入力してください。'); return; }
    setBusy('create');
    try {
      const body: Record<string, unknown> = { provider: kind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() };
      if (label.trim()) body.label = label.trim();
      if (projectId.trim()) body.projectId = projectId.trim();
      await api<{ provider: AiProvider }>('POST', '/ai-gateway/providers', body);
      setApiKey(''); setLabel(''); setProjectId('');
      setNotice('プロバイダー接続を追加し、利用可能なモデルを取得しました。APIキーは暗号化して保存しました。');
      await reload();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  const refreshProvider = async (p: AiProvider) => {
    if (busy) return;
    setBusy('refresh:' + p.id); setError(''); setNotice(''); setEditError(''); onAction?.();
    try {
      const res = await api<{ provider: AiProvider }>('POST', '/ai-gateway/providers/' + p.id + '/refresh', {});
      if (res.provider?.keyError) { setError(res.provider.keyError); await reload(); return; }
      setNotice('「' + p.label + '」の接続を確認し、モデル一覧を更新しました。');
      await reload();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };
  const updateKey = async (e: FormEvent<HTMLFormElement>, p: AiProvider) => {
    e.preventDefault(); if (busy) return;
    setEditError(''); setError(''); setNotice('');
    if (!editKey.trim()) { setEditError('新しいAPIキーを入力してください。'); return; }
    setBusy('key:' + p.id); onAction?.();
    let updated = false; let updatedProvider: AiProvider | null = null;
    try {
      const res = await api<{ provider: AiProvider }>('PUT', '/ai-gateway/providers/' + p.id, { apiKey: editKey.trim() });
      updated = true; updatedProvider = res.provider ?? null;
      setEditingId(null); setEditKey('');
    } catch (e) { setEditError((e as Error).message); }
    finally { setBusy(''); }
    if (updated) {
      if (updatedProvider?.keyError) setError(updatedProvider.keyError);
      else setNotice('「' + p.label + '」のAPIキーを更新しました。モデル一覧も再取得しています。');
      try { await reload(); } catch (e) { setNotice(''); setError('APIキーは更新しましたが、モデル一覧の再読み込みに失敗しました: ' + (e as Error).message); }
    }
  };
  const deleteProvider = async (p: AiProvider) => {
    if (busy) return;
    if (!window.confirm('プロバイダー接続「' + p.label + '」を削除しますか？保存されたAPIキーもRockから削除されます。')) return;
    setBusy('delete:' + p.id); setError(''); setNotice(''); setEditError(''); onAction?.();
    try {
      await api<{ deleted: boolean }>('DELETE', '/ai-gateway/providers/' + p.id);
      if (editingId === p.id) { setEditingId(null); setEditKey(''); }
      setNotice('プロバイダー接続「' + p.label + '」を削除しました。');
      await reload();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  };

  useEffect(() => {
    if (editingId && !providers.some((p) => p.id === editingId)) { setEditingId(null); setEditKey(''); }
  }, [providers, editingId]);

  return (
    <section aria-label="AIプロバイダー接続" className="grid gap-4 lg:grid-cols-[minmax(0,220px)_minmax(0,1fr)] lg:gap-8">
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-medium"><KeyRound className="size-4" />AIプロバイダー接続</h3>
        <p className="mt-1 text-xs leading-5 text-fu-muted">ChatGPT（OpenAI API）やOpenCodeなどのAPIキーをRock側で暗号化して保存し、AIアシスタントで使うモデルを選びます。APIキーは保存後に再表示せず、末尾4文字だけ表示します。</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Badge tone={providers.length > 0 ? 'green' : 'plain'}>{providers.length}件の接続</Badge>
          <span className="inline-flex items-center gap-1 text-xs text-fu-muted"><ShieldCheck className="size-3.5" />管理者のみ設定可能</span>
        </div>

      </div>

      <div className="min-w-0 space-y-4">
        {notice && <p role="status" className="rounded-fu-md bg-fu-positive-soft px-3 py-2.5 text-xs text-fu-positive-text">{notice}</p>}
        {error && <p role="alert" className="rounded-fu-md bg-fu-negative-soft px-3 py-2.5 text-xs leading-5 text-fu-negative-text">{error}</p>}

        <form onSubmit={(e) => void createProvider(e)} aria-label="プロバイダーを追加" className="space-y-4 rounded-fu-md border border-fu-line bg-fu-sunken/60 p-4" noValidate>
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">プロバイダーを追加</p>
            <span className="text-xs text-fu-muted">APIキーはパスワード入力・暗号化保存</span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor="provider-kind" className="block text-xs leading-5 text-fu-muted">プロバイダー種別</label>
              <select id="provider-kind" value={kind} onChange={(e) => changeKind(e.target.value as ProviderKind)} disabled={Boolean(busy)} className={cn(selectClass, 'mt-1 w-full rounded-fu-sm')}>
                {PRESETS.map((p) => <option key={p.kind} value={p.kind}>{PROVIDER_KIND_LABELS[p.kind]}</option>)}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor="provider-name" className="block text-xs leading-5 text-fu-muted">接続名（任意）</label>
              <input id="provider-name" value={label} onChange={(e) => setLabel(e.target.value)} disabled={Boolean(busy)} maxLength={60} placeholder={preset.defaultLabel} className={cn(inputClass, 'mt-1 w-full')} autoComplete="off" />
            </div>
          </div>
          <div>
            <label htmlFor="provider-base-url" className="block text-xs leading-5 text-fu-muted">接続先URL（ベースURL）</label>
            <input id="provider-base-url" aria-describedby="provider-base-url-help" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={Boolean(busy)} placeholder={kind === 'custom' ? 'https://example.com/v1' : preset.defaultBaseUrl} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="off" spellCheck={false} required />
          </div>
          <p id="provider-base-url-help" className="text-[11px] leading-5 text-fu-muted">{preset.help}</p>
          <div>
            <label htmlFor="provider-api-key" className="block text-xs leading-5 text-fu-muted">APIキー</label>
            <input id="provider-api-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} disabled={Boolean(busy)} placeholder={preset.keyPlaceholder} className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="new-password" spellCheck={false} />
          </div>
          <div>
            <label htmlFor="provider-project-id" className="block text-xs leading-5 text-fu-muted">プロジェクト識別子（任意）</label>
            <input id="provider-project-id" value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={Boolean(busy)} maxLength={128} placeholder="proj_..." className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="off" spellCheck={false} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={Boolean(busy) || !apiKey.trim() || !baseUrl.trim()}><Plus className="size-3.5" />{busy === 'create' ? '確認・保存中…' : '接続を追加してモデルを取得'}</Button>
            <span className="text-xs leading-5 text-fu-muted">接続テスト（<code className="font-mono">GET /models</code>）に成功した場合だけ保存します。</span>
          </div>
        </form>

        {providers.length === 0 ? <Empty>プロバイダー接続はまだありません。上のフォームからAPIキーを登録してください。</Empty> : (
          <ul aria-label="登録済みプロバイダー接続" className="grid gap-3 lg:grid-cols-2">
            {providers.map((p) => {
              const rowBusy = Boolean(busy);
              return (
                <li key={p.id} aria-label={'プロバイダー接続 ' + p.label} className="flex min-w-0 flex-col rounded-fu-md border border-fu-line bg-fu-surface px-3.5 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium" title={p.label}>{p.label}</p>
                      <p className="mt-0.5 text-xs text-fu-muted">{PROVIDER_KIND_LABELS[p.provider]}</p>
                    </div>
                    <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
                      {p.inUse && <Badge tone="blue">アシスタント使用中</Badge>}
                      <Badge tone={p.keyError ? 'red' : 'plain'}>{p.models.length}モデル</Badge>
                    </div>
                  </div>
                  <dl className="mt-2.5 space-y-1 text-xs leading-5">
                    <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">接続先</dt><dd className="min-w-0 break-all font-mono text-[11px] text-fu-body">{p.baseUrl}</dd></div>
                    {p.projectId && <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">プロジェクト</dt><dd className="min-w-0 break-all font-mono text-[11px] text-fu-body">{p.projectId}</dd></div>}
                    <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">APIキー</dt><dd className="font-mono text-fu-body">…{p.keyLast4}</dd></div>
                    <div className="flex gap-2"><dt className="shrink-0 text-fu-muted">最終確認</dt><dd className="text-fu-muted">{p.modelsFetchedAt ? when(p.modelsFetchedAt) : '未確認'}</dd></div>
                  </dl>
                  {p.keyError && <p role="alert" className="mt-2 rounded-fu-sm bg-fu-negative-soft px-2.5 py-2 text-xs leading-5 text-fu-negative-text">{p.keyError}</p>}
                  {p.models.length > 0 && (
                    <div role="region" tabIndex={0} aria-label={'利用可能なモデル ' + p.label} className="mt-2 max-h-24 overflow-y-auto rounded-fu-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent">
                      <div className="flex flex-wrap gap-1">{p.models.map((m) => <Badge key={m.id} tone="plain"><span className="font-mono text-[11px]">{m.id}</span></Badge>)}</div>
                    </div>
                  )}
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <Button type="button" size="sm" disabled={rowBusy} onClick={() => void refreshProvider(p)}><RefreshCw className={cn('size-3.5', busy === 'refresh:' + p.id && 'animate-spin')} />{busy === 'refresh:' + p.id ? '確認中…' : '接続を確認・モデル更新'}</Button>
                    <Button type="button" size="sm" disabled={rowBusy} onClick={() => { setEditingId(editingId === p.id ? null : p.id); setEditKey(''); setEditError(''); }}><KeyRound className="size-3.5" />{editingId === p.id ? '閉じる' : 'APIキーを更新'}</Button>
                    <Button type="button" size="sm" disabled={rowBusy || p.inUse} title={p.inUse ? 'AIアシスタントで使用中のため削除できません。先にアシスタントを無効化してください。' : undefined} onClick={() => void deleteProvider(p)}><Trash2 className="size-3.5" />{busy === 'delete:' + p.id ? '削除中…' : '削除'}</Button>
                  </div>
                  {p.inUse && <p className="mt-1.5 text-[11px] leading-5 text-fu-muted">AIアシスタントで使用中のため削除できません。先にアシスタントを無効化するか、別の接続へ変更してください。</p>}
                  {editingId === p.id && (
                    <form onSubmit={(e) => void updateKey(e, p)} aria-label={'APIキーを更新 ' + p.label} className="mt-3 rounded-fu-sm border border-fu-line bg-fu-sunken/70 p-3" noValidate>
                      <label htmlFor={'provider-edit-key-' + p.id} className="block text-xs leading-5 text-fu-muted">新しいAPIキー（現在：末尾 {p.keyLast4}）</label>
                      <input id={'provider-edit-key-' + p.id} aria-describedby={'provider-edit-key-help-' + p.id} type="password" value={editKey} onChange={(e) => setEditKey(e.target.value)} disabled={rowBusy} placeholder="新しいAPIキーを入力" className={cn(inputClass, 'mt-1 w-full font-mono text-xs')} autoComplete="new-password" spellCheck={false} />
                      {editError && <p role="alert" className="mt-2 rounded-fu-sm bg-fu-negative-soft px-2.5 py-2 text-xs text-fu-negative-text">{editError}</p>}
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button type="submit" size="sm" variant="primary" disabled={rowBusy || !editKey.trim()}>{busy === 'key:' + p.id ? '更新中…' : '更新する'}</Button>
                        <Button type="button" size="sm" disabled={rowBusy} onClick={() => { setEditingId(null); setEditKey(''); setEditError(''); }}>キャンセル</Button>
                        <span id={'provider-edit-key-help-' + p.id} className="self-center text-[11px] text-fu-muted">更新時に接続確認とモデル再取得を行います。</span>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
