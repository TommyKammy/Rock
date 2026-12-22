import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { blocksToPlainText, createBlock, createDoc, markdownToBlocks, type Doc } from '../../vendor/nobita/core/index.js';
import { ja } from '../../vendor/nobita/element/locales/ja.js';
import { NobitaEditor as NobitaEditorSurface, type NobitaReactHandle } from '../../vendor/nobita/react/index.js';
import { NOBITA_THEME_VARS } from './NobitaEditor';
import { cn } from '@/lib/utils';

/** Convert Rock's stored plain text (including legacy markdown-like lines) into a Nobita document. */
export function docFromPlainText(text: string): Doc {
  const normalized = (text ?? '').replace(/\r\n?/g, '\n');
  const parsed = markdownToBlocks(normalized);
  const blocks = parsed.blocks.length ? parsed.blocks : [createBlock('paragraph')];
  return createDoc({ title: '', blocks });
}

/** Convert the edited Nobita document back into structured plain text so existing Rock APIs and feeds keep working. */
export function plainTextFromDoc(doc: Doc): string {
  return blocksToPlainText(doc.blocks);
}

const COMPACT_VARS: Record<string, string> = {
  '--nb-page-width': '100%',
  '--nb-page-padding-y': '8px',
  '--nb-page-padding-x': '10px',
  '--nb-page-padding-bottom': '14px',
  '--nb-tail-min-height': '24px',
  '--nb-db-bleed': '0px',
};

export type NobitaTextInputProps = {
  name?: string;
  id?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  maxLength?: number;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  minHeight?: string;
  readOnly?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  [key: string]: unknown;
};

/**
 * A compact Nobita editing surface for Rock's free-text fields (notes, activity, comments, descriptions, remarks, custom text).
 * The visible editor is Nobita; a hidden native textarea carries the serialized plain text for existing forms/FormData.
 */
export function NobitaTextInput({
  name, id, value, defaultValue = '', onChange, maxLength, placeholder, ariaLabel,
  className, style, minHeight, readOnly = false, disabled = false, autoFocus = false,
}: NobitaTextInputProps) {
  const controlled = value !== undefined;
  const [inner, setInner] = useState(defaultValue);
  const text = controlled ? (value ?? '') : inner;
  const lastRef = useRef(text);
  const handle = useRef<NobitaReactHandle>(null);
  const initialDoc = useRef<Doc>(docFromPlainText(text));
  const isCompact = minHeight !== undefined && minHeight !== '';

  // External resets (form reload, draft restore, submit clearing the TimelineKit textarea) replace the document.
  useEffect(() => {
    const external = text ?? '';
    if (external === lastRef.current) return;
    lastRef.current = external;
    handle.current?.setDoc(docFromPlainText(external));
  }, [text]);

  useEffect(() => {
    if (autoFocus) handle.current?.focus();
  }, [autoFocus]);

  // These compact fields have no document title: hide Nobita's built-in title region so all typing goes to the body.
  useEffect(() => {
    const host = handle.current?.element; const root = host?.editor?.root;
    if (!host || !root) return;
    if (minHeight) host.setAttribute('min-height', minHeight);
    const style = document.createElement('style');
    style.dataset.nobitaHostTitle = '';
    style.textContent = '.nb-title-wrap { display: none !important; }';
    root.appendChild(style);
    return () => style.remove();
  }, [minHeight]);

  const handleChange = (doc: Doc, meta?: { source?: string }) => {
    if (meta?.source !== 'update') return;
    let next = plainTextFromDoc(doc);
    if (maxLength !== undefined && next.length > maxLength) next = next.slice(0, maxLength);
    if (next === lastRef.current) return;
    lastRef.current = next;
    if (!controlled) setInner(next);
    onChange?.(next);
  };

  return (
    <div
      className={cn(
        'min-w-0 overflow-hidden rounded-fu-md border border-fu-line-strong bg-fu-surface transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-fu-accent',
        disabled && 'pointer-events-none opacity-60',
        className,
      )}
      style={style}
      data-rock-nobita-field={name || ariaLabel || 'text'}
      role={ariaLabel ? 'group' : undefined}
      aria-label={ariaLabel}
    >
      <NobitaEditorSurface
        ref={handle}
        doc={initialDoc.current}
        theme="light"
        readonly={readOnly || disabled}
        dictionary={ja}
        placeholder={placeholder ?? '入力してください…'}
        minHeight={minHeight ?? '88px'}
        onChange={handleChange}
        style={{ ...NOBITA_THEME_VARS, ...(minHeight ? COMPACT_VARS : {}), ...(isCompact ? { minHeight } : {}) } as CSSProperties}
      />
      {name && (
        <textarea
          id={id}
          name={name}
          value={text}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
          data-rock-nobita-value={name}
          style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }}
        />
      )}
      {maxLength !== undefined && text.length > Math.floor(maxLength * 0.8) && (
        <div aria-hidden="true" className="px-2.5 pb-1 text-right text-[11px] text-fu-muted">{text.length} / {maxLength}</div>
      )}
    </div>
  );
}

/** Bridges the plain-text TimelineKit composer textarea to a Nobita editing surface without giving up TimelineKit's submit/draft state machine. */
function ComposerBridge({ textarea, maxLength }: { textarea: HTMLTextAreaElement; maxLength: number | undefined }) {
  const [value, setValue] = useState(textarea.value);
  const lastRef = useRef(textarea.value);
  const pushToTimeline = (next: string) => {
    if (next === lastRef.current) return;
    lastRef.current = next;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, next);
    textarea.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    setValue(next);
  };
  useEffect(() => {
    const syncFromTextarea = () => {
      if (textarea.value !== lastRef.current) { lastRef.current = textarea.value; setValue(textarea.value); }
    };
    textarea.addEventListener('input', syncFromTextarea);
    const root = textarea.getRootNode();
    const host = root instanceof ShadowRoot ? root.host : null;
    const onState = () => syncFromTextarea();
    host?.addEventListener('timeline-state-change', onState);
    host?.addEventListener('timeline-draft-state', onState);
    const timer = window.setInterval(syncFromTextarea, 500);
    return () => { textarea.removeEventListener('input', syncFromTextarea); host?.removeEventListener('timeline-state-change', onState); host?.removeEventListener('timeline-draft-state', onState); window.clearInterval(timer); };
  }, [textarea]);
  return (
    <NobitaTextInput
      value={value}
      onChange={pushToTimeline}
      maxLength={maxLength}
      ariaLabel="コメント"
      placeholder="コメントを入力（「/」で見出しやリストを挿入）…"
      minHeight="64px"
      className="rock-nobita-composer-field"
      style={{ border: '1px solid var(--fu-line-strong, #c9c7c2)', borderRadius: '8px', background: 'var(--fu-surface, #fff)', marginBottom: '10px' }}
    />
  );
}

/** TimelineKit onComposerMount hook: replaces the visible composer textarea inside TimelineKit's shadow DOM with Nobita. */
export function mountNobitaComposer({ textarea, container, signal }: { textarea: HTMLTextAreaElement; container: HTMLElement; signal: AbortSignal }) {
  try {
    textarea.style.display = 'none';
    textarea.tabIndex = -1;
    textarea.setAttribute('aria-hidden', 'true');
    const host = document.createElement('div');
    host.dataset.rockNobitaComposer = 'true';
    host.style.display = 'block';
    host.style.margin = '0 0 4px';
    container.insertBefore(host, container.firstChild);
    const maxLength = Number(textarea.closest('form')?.querySelector('[data-timeline-comment-max]')?.textContent) || undefined;
    const root = createRoot(host);
    root.render(<ComposerBridge textarea={textarea} maxLength={maxLength} />);
    const cleanup = () => { try { root.unmount(); } catch { /* already unmounted */ } host.remove(); textarea.style.display = ''; textarea.tabIndex = 0; textarea.removeAttribute('aria-hidden'); };
    if (signal.aborted) cleanup(); else signal.addEventListener('abort', cleanup, { once: true });
  } catch (error) {
    console.error('Nobita composer mount failed; keeping the standard TimelineKit composer.', error);
    textarea.style.display = ''; textarea.tabIndex = 0; textarea.removeAttribute('aria-hidden');
  }
}
