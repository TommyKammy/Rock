import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Doc } from '../../vendor/nobita/core/index.js';
import { docFromPlainText, plainTextFromDoc, replaceBlocksWithLiteralText, replaceLiteralSelection, type LiteralInsertion, type TextSelection } from '@/lib/nobitaPlainText';
import { ja } from '../../vendor/nobita/element/locales/ja.js';
import { NobitaEditor as NobitaEditorSurface, type NobitaReactHandle } from '../../vendor/nobita/react/index.js';
import { NOBITA_THEME_VARS } from './NobitaEditor';
import { cn } from '@/lib/utils';

export { docFromPlainText, plainTextFromDoc } from '@/lib/nobitaPlainText';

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
  ...rest
}: NobitaTextInputProps) {
  const controlled = value !== undefined;
  const [inner, setInner] = useState(defaultValue);
  const text = controlled ? (value ?? '') : inner;
  const labelText = ariaLabel ?? (typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined);
  const hiddenRef = useRef<HTMLTextAreaElement>(null);
  const lastRef = useRef(text);
  const handle = useRef<NobitaReactHandle>(null);
  const initialDoc = useRef<Doc>(docFromPlainText(text));
  const isCompact = minHeight !== undefined && minHeight !== '';
  const overLimit = maxLength !== undefined && text.length > maxLength;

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

  // Native constraint validation: an over-limit value keeps its full text in the form control but blocks form submission.
  useEffect(() => {
    const el = hiddenRef.current; if (!el) return;
    el.setCustomValidity(overLimit && maxLength !== undefined ? '最大 ' + maxLength + ' 文字を超えています。' : '');
  }, [overLimit, maxLength, text]);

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
    // Programmatic prop resets emit 'replace'; user edits, undo and redo all update Rock's plain-text value.
    if (meta?.source && meta.source !== 'update' && meta.source !== 'undo' && meta.source !== 'redo') return;
    const next = plainTextFromDoc(doc);
    if (next === lastRef.current) return;
    lastRef.current = next;
    if (!controlled) setInner(next);
    onChange?.(next);
  };

  // Rock stores plain text: keep pasted multi-line text, blank lines, URLs and typed Markdown-like syntax literal.
  useEffect(() => {
    if (readOnly || disabled) return;
    const host = handle.current?.element;
    const root = host?.editor?.root as EventTarget | undefined;
    if (!host || !root) return;
    const applyLiteral = (literal: string): boolean => {
      const editor = host.editor as any;
      if (!editor || typeof editor.getDoc !== 'function' || !editor.store || typeof editor.store.update !== 'function') return false;
      const doc = editor.getDoc() as Doc | null; if (!doc) return false;
      const selectedIds: string[] = typeof editor.getSelectedBlockIds === 'function' ? (editor.getSelectedBlockIds() as string[]) : [];
      let inserted: LiteralInsertion | null;
      if (selectedIds.length > 0) {
        inserted = replaceBlocksWithLiteralText(doc, selectedIds, literal);
      } else {
        const selection = typeof editor.getSelection === 'function' ? editor.getSelection() as TextSelection | null : null;
        if (!selection?.anchor?.blockId || !selection?.focus?.blockId) return false;
        inserted = replaceLiteralSelection(doc, selection, literal);
      }
      if (!inserted) return false;
      if (selectedIds.length > 0 && typeof editor.clearBlockSelection === 'function') editor.clearBlockSelection();
      const caret = { blockId: inserted.blockId, offset: inserted.offset };
      const options: { selection: { anchor: typeof caret; focus: typeof caret }; mergeKey?: string } = { selection: { anchor: caret, focus: caret } };
      // Consecutive spaces join the current typing undo group, matching normal Nobita input history.
      if (literal === ' ') options.mergeKey = 'text:' + inserted.blockId;
      editor.store.update(() => inserted!.doc, options);
      if (typeof editor.focus === 'function') editor.focus(inserted.blockId, inserted.offset);
      return true;
    };
    const onPaste = (event: Event) => {
      const e = event as ClipboardEvent;
      // Spreadsheet apps may attach both an image and text; these plain-text fields prefer the text. Images without text fall through to Nobita.
      const pasted = e.clipboardData?.getData('text/plain');
      if (!pasted) return;
      if (!applyLiteral(pasted)) return;
      e.preventDefault(); e.stopImmediatePropagation();
    };
    const onBeforeInput = (event: Event) => {
      const e = event as InputEvent;
      if (e.inputType !== 'insertText' || e.data !== ' ' || e.isComposing) return;
      const editor = host.editor as any;
      // Block selection is handled by Nobita itself; only a caret/range inside one block takes the literal space path.
      if (editor && typeof editor.getSelectedBlockIds === 'function' && editor.getSelectedBlockIds().length > 0) return;
      const selection = editor && typeof editor.getSelection === 'function' ? editor.getSelection() as TextSelection | null : null;
      if (!selection?.anchor?.blockId || selection.anchor.blockId !== selection.focus?.blockId) return;
      if (!applyLiteral(' ')) return;
      e.preventDefault(); e.stopImmediatePropagation();
    };
    root.addEventListener('paste', onPaste, true);
    root.addEventListener('beforeinput', onBeforeInput, true);
    return () => { root.removeEventListener('paste', onPaste, true); root.removeEventListener('beforeinput', onBeforeInput, true); };
  }, [readOnly, disabled]);

  return (
    <div
      className={cn(
        'min-w-0 overflow-hidden rounded-fu-md border border-fu-line-strong bg-fu-surface transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-fu-accent',
        overLimit && 'border-fu-negative-text',
        disabled && 'pointer-events-none opacity-60',
        className,
      )}
      style={style}
      data-rock-nobita-field={name || labelText || 'text'}
      aria-disabled={disabled || undefined}
      role={labelText ? 'group' : undefined}
      aria-label={labelText}
      aria-invalid={overLimit || undefined}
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
          ref={hiddenRef}
          id={id}
          name={name}
          value={text}
          tabIndex={-1}
          aria-hidden="true"
          data-rock-nobita-value={name}
          onChange={() => { /* controlled by the Nobita surface; kept for native validation/FormData */ }}
          onFocus={() => handle.current?.focus()}
          onInvalid={(e) => { e.preventDefault(); handle.current?.focus(); }}
          style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }}
        />
      )}
      {maxLength !== undefined && (text.length > Math.floor(maxLength * 0.8) || overLimit) && (
        <div className={cn('flex items-start justify-between gap-2 px-2.5 pb-1 text-[11px]', overLimit ? 'text-fu-negative-text' : 'text-fu-muted')}>
          {overLimit ? <span role="alert">最大 {maxLength.toLocaleString('ja-JP')} 文字を超えています（{text.length.toLocaleString('ja-JP')} 文字）。{Math.max(1, text.length - maxLength)} 文字減らしてから保存してください。</span> : <span />}
          <span aria-hidden="true" className="shrink-0 tabular-nums">{text.length} / {maxLength}</span>
        </div>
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
      style={{ border: '1px solid var(--fu-line, #ececec)', borderRadius: '10px', background: 'var(--fu-sunken, #fafafa)', marginBottom: '2px' }}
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
