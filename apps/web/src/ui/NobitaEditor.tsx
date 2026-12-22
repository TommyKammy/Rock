import { AlertCircle, Check, Eye, LoaderCircle, Pencil, Save } from 'lucide-react';
import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Doc } from '../../vendor/nobita/core/index.js';
import { ja } from '../../vendor/nobita/element/locales/ja.js';
import { NobitaEditor as NobitaEditorSurface, type NobitaReactHandle } from '../../vendor/nobita/react/index.js';
import { Button } from './kit';
import { cn } from '@/lib/utils';

export type NobitaEditorSave = { title: string; doc: unknown | null };

export type NobitaEditorProps = {
  /** Rock's document title (note_document.title). */
  title: string;
  /** Existing Nobita JSON document from GET /documents/:id (or null while a new note is being prepared). */
  doc: unknown;
  /** Parent-enforced read-only mode. The local 閲覧モード toggle is available when this is false. */
  readOnly?: boolean;
  /** Parent-reported save in progress. The component also tracks its own in-flight onSave promise. */
  saving?: boolean;
  /** Called by the 保存 button. doc is null when only the title changed; otherwise it is the parsed Nobita Doc JSON. */
  onSave: (v: NobitaEditorSave) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  className?: string;
  /** First empty paragraph hint. Defaults to a Japanese prompt. */
  placeholder?: string;
};

const TITLE_MAX = 200;
const DEFAULT_PLACEHOLDER = '「/」でコマンドを入力、または議事録を入力…';

// Loopo tokens (--fu-*) mapped onto Nobita's --nb-* host custom properties.
export const NOBITA_THEME_VARS: Record<string, string> = {
  '--nb-font': 'var(--fu-font)',
  '--nb-mono': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  '--nb-bg': 'var(--fu-surface)',
  '--nb-surface': 'var(--fu-surface)',
  '--nb-bg-subtle': 'var(--fu-sunken)',
  '--nb-hover': 'var(--fu-hover)',
  '--nb-text': 'var(--fu-ink)',
  '--nb-text-secondary': 'var(--fu-body)',
  '--nb-text-tertiary': 'var(--fu-muted)',
  '--nb-text-placeholder': 'var(--fu-muted)',
  '--nb-border': 'var(--fu-line)',
  '--nb-border-strong': 'var(--fu-line-strong)',
  '--nb-accent': 'var(--fu-accent)',
  '--nb-accent-soft': 'var(--fu-accent-soft)',
  '--nb-selection': 'rgba(253, 75, 35, 0.18)',
  '--nb-code-bg': 'var(--fu-sunken)',
  '--nb-shadow': 'var(--fu-shadow-card)',
  '--nb-shadow-lg': 'var(--fu-shadow-overlay)',
  '--nb-callout-info': 'var(--fu-tint-2)',
  '--nb-callout-info-border': 'var(--fu-line-strong)',
  '--nb-callout-success': 'var(--fu-positive-soft)',
  '--nb-callout-success-border': 'var(--fu-line-strong)',
  '--nb-callout-warning': 'var(--fu-warning-soft)',
  '--nb-callout-warning-border': 'var(--fu-line-strong)',
  '--nb-callout-danger': 'var(--fu-negative-soft)',
  '--nb-callout-danger-border': 'var(--fu-line-strong)',
  '--nb-page-width': '100%',
  '--nb-page-padding-y': '18px',
  '--nb-page-padding-x': '12px',
  '--nb-page-padding-bottom': '56px',
  '--nb-tail-min-height': '44px',
  '--nb-db-bleed': '0px',
};

type Outcome = { kind: 'idle' | 'saved' | 'error'; message?: string };

const STATUS_CLASS: Record<'idle' | 'busy' | 'dirty' | 'saved' | 'error', string> = {
  idle: 'bg-fu-sunken text-fu-muted',
  busy: 'bg-fu-sunken text-fu-body',
  dirty: 'bg-fu-warning-soft text-fu-warning-text',
  saved: 'bg-fu-positive-soft text-fu-positive-text',
  error: 'bg-fu-negative-soft text-fu-negative-text',
};

export function NobitaEditor({
  title,
  doc,
  readOnly = false,
  saving = false,
  onSave,
  onDirtyChange,
  className,
  placeholder = DEFAULT_PLACEHOLDER,
}: NobitaEditorProps) {
  const editorRef = useRef<NobitaReactHandle>(null);
  const titleId = useId();
  const [savedTitle, setSavedTitle] = useState(title);
  const [draftTitle, setDraftTitle] = useState(title);
  const [docDirty, setDocDirty] = useState(false);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const docRevisionRef = useRef(0);
  const titleRevisionRef = useRef(0);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Rock's title lives outside the document JSON. Hiding Nobita's built-in title keeps the
  // host title input as the single title editor; the body, slash menu and tables stay untouched.
  useEffect(() => {
    const host = editorRef.current?.element;
    const root = host?.editor?.root;
    if (!host || !root) return;
    // The element clears --nb-min-height on connect unless the min-height attribute is present.
    host.setAttribute('min-height', '300px');
    const style = document.createElement('style');
    style.dataset.nobitaHostTitle = '';
    style.textContent = '.nb-title-wrap { display: none !important; }';
    root.appendChild(style);
    return () => style.remove();
  }, []);

  // External title changes (reload after 409, switching notes) refresh both the input and baseline.
  useEffect(() => {
    setSavedTitle(title);
    setDraftTitle(title);
    setOutcome((previous) => (previous.kind === 'error' ? { kind: 'idle' } : previous));
  }, [title]);

  // A new doc prop means the parent supplied a fresh server copy; pending local changes are gone.
  useEffect(() => {
    setDocDirty(false);
    setOutcome((previous) => (previous.kind === 'error' ? { kind: 'idle' } : previous));
  }, [doc]);

  // Keep the hidden Nobita title in sync with the saved Rock title so ref.getJSON() carries it too.
  useEffect(() => {
    const editor = editorRef.current?.element?.editor;
    if (editor && editor.getDoc().title !== savedTitle) editor.setTitle(savedTitle);
  }, [doc, savedTitle]);

  const locked = Boolean(readOnly);
  const pending = busy || Boolean(saving);
  // Freeze the editor while a save is in flight: the server copy that arrives on success must not overwrite keypresses.
  const viewOnly = locked || preview || pending;
  const normalizedTitle = draftTitle.trim();
  const titleMissing = normalizedTitle.length === 0;
  const titleDirty = normalizedTitle !== savedTitle;
  const dirty = titleDirty || docDirty;

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  // Only genuine user edits ('update') make the body dirty. 'replace' (setDoc / prop refresh),
  // 'set-title' and other internal sources never mark a save as pending.
  const handleChange = useCallback((_nextDoc: unknown, meta: { source: string }) => {
    if (meta.source === 'replace') return;
    if (meta.source !== 'update') return;
    docRevisionRef.current += 1;
    setDocDirty(true);
    setOutcome((previous) => (previous.kind === 'error' ? { kind: 'idle' } : previous));
  }, []);

  const handleTitleChange = (value: string) => {
    if (viewOnly) return;
    titleRevisionRef.current += 1;
    setDraftTitle(value);
    setOutcome((previous) => (previous.kind === 'error' ? { kind: 'idle' } : previous));
  };

  const handleSave = async () => {
    if (viewOnly || pending || busyRef.current) return;
    const nextTitle = draftTitle.trim();
    if (!nextTitle) {
      setOutcome({ kind: 'error', message: 'タイトルを入力してください。' });
      return;
    }
    if (!dirty) return;

    // Capture the exact live document from Nobita right before saving.
    let docPayload: unknown | null = null;
    if (docDirty) {
      const raw = editorRef.current?.getJSON();
      if (!raw) {
        setOutcome({ kind: 'error', message: '本文を取得できませんでした。もう一度お試しください。' });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        docPayload = parsed;
      } catch {
        setOutcome({ kind: 'error', message: '本文を JSON として読み取れませんでした。もう一度お試しください。' });
        return;
      }
    }

    const startDocRevision = docRevisionRef.current;
    const startTitleRevision = titleRevisionRef.current;
    busyRef.current = true;
    setBusy(true);
    setOutcome({ kind: 'idle' });
    try {
      await onSave({ title: nextTitle, doc: docPayload });
      if (!mountedRef.current) return;
      // Edits made while the request was in flight stay dirty; otherwise the saved value is clean.
      if (titleRevisionRef.current === startTitleRevision) {
        setSavedTitle(nextTitle);
        setDraftTitle(nextTitle);
      } else {
        setSavedTitle(nextTitle);
      }
      if (docRevisionRef.current === startDocRevision) setDocDirty(false);
      const editor = editorRef.current?.element?.editor;
      if (editor && editor.getDoc().title !== nextTitle) editor.setTitle(nextTitle);
      setOutcome({ kind: 'saved' });
    } catch (error) {
      if (!mountedRef.current) return;
      const status = (error as { status?: unknown } | null)?.status;
      const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : '不明なエラーが発生しました。';
      const hint = status === 409
        ? 'ほかの人が先に更新した可能性があります。最新の内容を読み込んでから、もう一度お試しください。'
        : '入力内容はエディタに残っています。時間をおいて、もう一度保存してください。';
      // Keep dirty state and editor content intact so the user can retry without losing work.
      setOutcome({ kind: 'error', message: `保存できませんでした：${detail} ${hint}` });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  let statusKey: 'idle' | 'busy' | 'dirty' | 'saved' | 'error' = 'idle';
  let statusText = '変更はありません。';
  let statusIcon: ReactNode = null;
  if (pending) {
    statusKey = 'busy';
    statusText = '保存中…';
    statusIcon = <LoaderCircle className="animate-spin" />;
  } else if (!viewOnly && titleMissing) {
    statusKey = 'error';
    statusText = 'タイトルを入力してください。';
    statusIcon = <AlertCircle />;
  } else if (outcome.kind === 'error') {
    statusKey = 'error';
    statusText = outcome.message ?? '保存に失敗しました。';
    statusIcon = <AlertCircle />;
  } else if (dirty) {
    statusKey = 'dirty';
    statusText = viewOnly ? '未保存の変更があります。編集に戻って保存してください。' : '未保存の変更があります。';
    statusIcon = <AlertCircle />;
  } else if (outcome.kind === 'saved') {
    statusKey = 'saved';
    statusText = '保存しました。';
    statusIcon = <Check />;
  } else if (viewOnly) {
    statusKey = 'idle';
    statusText = locked ? '閲覧専用です。' : '閲覧モードです。編集するには「編集に戻る」を押してください。';
  }

  return (
    <section
      className={cn('flex min-w-0 flex-col overflow-hidden rounded-fu-lg border border-fu-line bg-fu-surface text-fu-ink shadow-fu-card', className)}
      data-nobita-editor=""
      aria-label="議事録エディタ"
    >
      <header className="flex flex-wrap items-start gap-x-2 gap-y-2 px-4 pt-3 pb-1.5">
        <div className="min-w-[160px] flex-1">
          <label htmlFor={titleId} className="sr-only">議事録のタイトル</label>
          <input
            id={titleId}
            data-testid="nobita-title"
            value={draftTitle}
            onChange={(event) => handleTitleChange(event.target.value)}
            readOnly={viewOnly}
            maxLength={TITLE_MAX}
            placeholder="議事録のタイトル"
            aria-invalid={!viewOnly && titleMissing ? true : undefined}
            className={cn(
              'w-full min-w-0 rounded-fu-sm border-0 bg-transparent px-0 py-1 text-[17px] leading-6 font-medium tracking-[-0.02em] text-fu-ink outline-none placeholder:text-fu-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fu-accent',
              viewOnly && 'cursor-default',
            )}
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {locked ? (
            <span className="inline-flex h-7 items-center rounded-full border border-fu-line bg-fu-hover px-3 text-xs font-medium text-fu-body">閲覧専用</span>
          ) : (
            <Button
              size="sm"
              data-testid="nobita-readonly-toggle"
              aria-pressed={preview}
              onClick={() => setPreview((value) => !value)}
              disabled={pending}
            >
              {preview ? <Pencil /> : <Eye />}
              {preview ? '編集に戻る' : '閲覧モード'}
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            data-testid="nobita-save"
            onClick={() => void handleSave()}
            disabled={pending || !dirty || viewOnly || titleMissing}
          >
            {pending ? <LoaderCircle className="animate-spin" /> : <Save />}
            {pending ? '保存中…' : '保存'}
          </Button>
        </div>
      </header>

      <div className="px-4 pb-2.5">
        <p
          role={statusKey === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          data-testid="nobita-status"
          data-status={statusKey}
          className={cn('flex items-start gap-1.5 rounded-fu-sm px-2.5 py-1.5 text-xs leading-4 break-words', STATUS_CLASS[statusKey])}
        >
          {statusIcon && <span className="mt-px shrink-0">{statusIcon}</span>}
          <span className="min-w-0">{statusText}</span>
        </p>
      </div>

      <div className="min-w-0 border-t border-fu-line" data-testid="nobita-surface">
        <NobitaEditorSurface
          ref={editorRef}
          doc={doc as Doc | string | undefined}
          theme="light"
          readonly={viewOnly}
          dictionary={ja}
          placeholder={placeholder}
          onChange={handleChange}
          style={NOBITA_THEME_VARS as unknown as CSSProperties}
        />
      </div>
    </section>
  );
}

export default NobitaEditor;
