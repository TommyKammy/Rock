import { AlertCircle, Bot, Check, CheckCircle2, Loader2, LockKeyhole, RefreshCw, Send, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import type { ViewProps } from '@/App';
import { api, useData } from '@/lib/api';
import { buildChatHistory, CHAT_HISTORY_VERSION } from '@/lib/aiChatHistory';
import { Badge, Button, Card, Loading, Tile, cardClass } from '@/ui/kit';
import { cn } from '@/lib/utils';
import { EFFORT_LABELS } from './aiGatewayTypes';

type AssistantStatus = { available: boolean; model: string | null; effort: string | null; route: 'provider' | 'litellm' | null; providerLabel: string | null; reason: 'not_configured' | 'unavailable' | 'policy_blocked' | null; message: string | null };
type Step = { name: string; label: string; status: 'ok' | 'error' };
type ChatTurn = { id: number; role: 'user' | 'assistant'; content: string; steps?: Step[] };
type ChatResponse = { answer: string; model: string; effort: string | null; steps: Step[]; usage: { promptTokens: number; completionTokens: number; totalTokens: number } };

const SUGGESTIONS = [
  { label: '優先すべき商談', text: '今月の商談で優先すべき案件を教えて' },
  { label: '停滞している商談', text: '停滞している商談と、それぞれの次の一手を教えて' },
  { label: '未完了のタスク', text: '未完了のタスクを教えて' },
  { label: '今月のパイプライン', text: '今月のパイプラインの状況を要約して' },
];

export function AiAssistant({ me, go }: ViewProps) {
  const { data: status, error: statusError, reload: reloadStatus } = useData<AssistantStatus>('/ai-assistant/status', { pollMs: null });
  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nextId = useRef(1);
  const abortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sessionIdRef = useRef<string>(typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'session-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12));

  useEffect(() => () => { abortRef.current?.abort(); }, []);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [messages, busy]);

  const openSettings = () => { try { sessionStorage.setItem('rock-settings-category', 'ai-gateway'); } catch { /* private mode */ } go('settings'); };

  const clearConversation = () => {
    if (busy) return;
    abortRef.current?.abort(); setMessages([]); setError(''); setInput('');
    sessionIdRef.current = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'session-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const send = async (text?: string) => {
    const prompt = (text ?? input).trim();
    if (!prompt || busy || !status?.available || abortRef.current) return;
    setError('');
    const ac = new AbortController(); abortRef.current = ac;
    const userTurn: ChatTurn = { id: nextId.current++, role: 'user', content: prompt };
    const history = buildChatHistory(messages.map(({ role, content }) => ({ role, content })), prompt);
    setMessages((prev) => [...prev, userTurn]);
    setInput('');
    setBusy(true);
    try {
      const result = await api<ChatResponse>('POST', '/ai-assistant/chat', { messages: history, sessionId: sessionIdRef.current, historyVersion: CHAT_HISTORY_VERSION }, ac.signal);
      setMessages((prev) => [...prev, { id: nextId.current++, role: 'assistant', content: result.answer, steps: result.steps }]);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setMessages((prev) => prev.filter((m) => m.id !== userTurn.id));
      setInput((prev) => prev || prompt);
      setError((e as Error).message || 'AIアシスタントの呼び出しに失敗しました。');
    } finally {
      if (abortRef.current === ac) { abortRef.current = null; setBusy(false); }
    }
  };
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); void send(); };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); if (!busy && input.trim()) void send(); }
  };

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px] xl:items-start">
      <section aria-label="AIアシスタント" className={cn(cardClass, 'flex max-h-[calc(100dvh-170px)] min-h-[520px] min-w-0 flex-col overflow-hidden sm:min-h-[600px]')}>
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-fu-line px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <Tile icon={Sparkles} tone="blue" />
            <div className="min-w-0">
              <h2 className="text-[15px] font-medium tracking-[-0.01em]">Rock AIアシスタント</h2>
              <p className="truncate text-xs text-fu-muted">閲覧権限のあるRockのデータを調べて回答します（読み取り専用）</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {status?.available && status.model ? <Badge tone="blue"><span className="max-w-full break-all">{status.model}{status.effort ? ' · Effort: ' + (EFFORT_LABELS[status.effort] ?? status.effort) : ''}</span></Badge> : null}
            {messages.length > 0 && <Button size="sm" disabled={busy} onClick={clearConversation}><Trash2 className="size-3.5" />会話をクリア</Button>}
          </div>
        </header>

        {!status ? <Loading error={statusError} /> : !status.available ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
            <Tile icon={Bot} tone="plain" className="size-11" />
            <h2 className="mt-4 text-base font-medium">{status.reason === 'not_configured' ? 'AIアシスタントはまだ有効化されていません' : 'AIアシスタントを現在利用できません'}</h2>
            <p role="status" className="mt-2 max-w-md text-[13px] leading-6 text-fu-muted">{statusError ?? status.message ?? '管理者に設定の確認を依頼してください。'}</p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              {me.isAdmin ? <Button variant="primary" onClick={openSettings}>AIゲートウェイの設定を開く</Button> : null}
              <Button size="sm" onClick={() => void reloadStatus()}><RefreshCw className="size-3.5" />状態を更新</Button>
            </div>
            {!me.isAdmin && <p className="mt-4 text-xs leading-5 text-fu-muted">{status.reason === 'not_configured' ? '管理者（部長）が「設定・管理 > AIゲートウェイ > AIアシスタント」で有効化すると利用できます。' : '管理者（部長）にAIゲートウェイの設定確認を依頼してください。'}</p>}
          </div>
        ) : (
          <>
            <div ref={logRef} role="log" aria-live="polite" aria-label="AIアシスタントとの会話" className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-5">
              {messages.length === 0 ? (
                <div className="mx-auto flex max-w-2xl flex-col items-center py-6 text-center sm:py-10">
                  <Tile icon={Sparkles} tone="blue" className="size-11" />
                  <h2 className="mt-4 text-lg font-medium tracking-[-0.01em]">何をお手伝いしましょうか</h2>
                  <p className="mt-1.5 max-w-lg text-[13px] leading-6 text-fu-muted">商談・タスク・取引先について質問すると、あなたが閲覧できるRockのデータを確認して回答します。</p>
                  <div className="mt-5 grid w-full gap-2 sm:grid-cols-2">
                    {SUGGESTIONS.map((s) => (
                      <button key={s.label} type="button" disabled={busy} onClick={() => void send(s.text)}
                        className="group flex items-center justify-between gap-3 rounded-fu-md border border-fu-line bg-fu-surface px-3.5 py-3 text-left text-[13px] text-fu-body transition-colors hover:border-fu-line-strong hover:bg-fu-hover focus-visible:-outline-offset-2 disabled:opacity-50">
                        <span>{s.text}</span><Send className="size-3.5 shrink-0 text-fu-muted transition-colors group-hover:text-fu-accent-text" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              ) : messages.map((m) => (
                <div key={m.id} className={cn('flex gap-2.5', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                  {m.role === 'assistant' && <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-fu-line bg-fu-sunken text-fu-accent-text" aria-hidden="true"><Sparkles className="size-3.5" /></span>}
                  <div className={cn('max-w-[min(680px,88%)] rounded-fu-lg px-4 py-3 text-[13px] leading-6',
                    m.role === 'user' ? 'bg-fu-selected text-fu-ink' : 'border border-fu-line bg-fu-sunken/60 text-fu-ink')}>
                    <p className="whitespace-pre-wrap break-words">{m.content}</p>
                    {m.steps && m.steps.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-fu-line/70 pt-2.5" role="group" aria-label="参照したRockデータ">
                        <span className="mr-0.5 text-[11px] text-fu-muted">参照:</span>
                        {m.steps.map((step, index) => (
                          <span key={step.name + ':' + index} className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                            step.status === 'ok' ? 'border-fu-line bg-fu-surface text-fu-body' : 'border-fu-warning/25 bg-fu-warning-soft text-fu-warning-text')}>
                            {step.status === 'ok' ? <CheckCircle2 className="size-3" aria-hidden="true" /> : <AlertCircle className="size-3" aria-hidden="true" />}{step.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {busy && (
                <div className="flex gap-2.5">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-fu-line bg-fu-sunken text-fu-accent-text" aria-hidden="true"><Sparkles className="size-3.5" /></span>
                  <div className="inline-flex items-center gap-2 rounded-fu-lg border border-fu-line bg-fu-sunken/60 px-4 py-3 text-[13px] text-fu-muted" role="status"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Rockのデータを確認しています…</div>
                </div>
              )}
            </div>

            {error && <p role="alert" className="mx-4 mb-3 shrink-0 rounded-fu-md bg-fu-negative-soft px-3 py-2.5 text-xs leading-5 text-fu-negative-text sm:mx-5">{error}</p>}
            <form onSubmit={submit} className="shrink-0 border-t border-fu-line bg-fu-surface p-3 sm:p-4">
              <label className="sr-only" htmlFor="ai-assistant-input">AIへの質問</label>
              <textarea ref={inputRef} id="ai-assistant-input" aria-label="AIへの質問" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKeyDown}
                rows={2} maxLength={4000} disabled={!status.available} placeholder="Rockの商談やタスクについて質問する…（Enterで送信 / Shift+Enterで改行）"
                className="block min-h-[58px] w-full resize-none rounded-fu-md border border-fu-line-strong bg-fu-surface px-3 py-2.5 text-sm leading-6 text-fu-ink placeholder:text-fu-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent disabled:opacity-60" />
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] leading-4 text-fu-muted">読み取り専用・会話は保存されません。AIの回答は誤ることがあるため、重要な内容は元データで確認してください。</p>
                <Button type="submit" variant="primary" disabled={busy || !input.trim()} className="shrink-0">
                  {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : <Send className="size-4" />}{busy ? '確認中…' : '送信'}
                </Button>
              </div>
            </form>
          </>
        )}
      </section>

      <aside className="flex min-w-0 flex-col gap-4" aria-label="AIアシスタントの説明">
        <Card title="このアシスタントでできること">
          <ul className="space-y-2.5 text-[13px] leading-5 text-fu-body">
            {['商談の状況・停滞や期限超過の把握', '商談の検索と、詳細・最近の経緯の確認', '未完了タスク・取引先の確認', '回答の根拠として参照したRockデータの表示'].map((item) => (
              <li key={item} className="flex items-start gap-2"><Check className="mt-0.5 size-3.5 shrink-0 text-fu-positive-text" aria-hidden="true" /><span>{item}</span></li>
            ))}
          </ul>
        </Card>
        <Card title="データの扱いと安全面">
          <ul className="space-y-2.5 text-[13px] leading-5 text-fu-body">
            <li className="flex items-start gap-2"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-fu-accent-text" aria-hidden="true" /><span>読み取り専用です。Rockのデータを作成・更新・削除したり、メール・Webhookなどの外部アクションを実行したりしません。</span></li>
            <li className="flex items-start gap-2"><LockKeyhole className="mt-0.5 size-4 shrink-0 text-fu-accent-text" aria-hidden="true" /><span>閲覧できるデータは、ログインユーザーの権限と担当中の範囲に従います。</span></li>
            <li className="flex items-start gap-2"><Bot className="mt-0.5 size-4 shrink-0 text-fu-accent-text" aria-hidden="true" /><span>質問と閲覧権限内の一部データは、管理者が設定したAIプロバイダーまたはLiteLLM経由でAIモデルに送信されます。会話はRockに保存されず、画面を離れると消去されます。</span></li>
          </ul>
        </Card>
        <div className="rounded-fu-md border border-fu-line bg-fu-sunken/60 px-3.5 py-3 text-xs leading-5 text-fu-muted">
          <p className="flex items-center gap-1.5 font-medium text-fu-body"><Sparkles className="size-3.5" aria-hidden="true" />モデルとキーの管理</p>
          <p className="mt-1">モデル・Effortと認証情報は管理者の「設定・管理 &gt; AIゲートウェイ」で管理します。プロバイダーのAPIキーはRockサーバー側で暗号化して扱い、画面には再表示しません。</p>
        </div>
      </aside>
    </div>
  );
}
