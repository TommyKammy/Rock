// The app's parts, in the style of Loopo (Ingot UI's free, MIT-licensed system): white cards with a hairline, pill buttons, soft status pills.
import { type LucideIcon, Search, X } from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

const BUTTONS = {
  primary: 'text-fu-accent-ink shadow-fu-button [background:var(--fu-primary-grad)] hover:brightness-110',
  outline: 'border border-fu-line-strong bg-fu-surface text-fu-ink hover:bg-fu-hover',
};
export function Button({ variant = 'outline', size = 'md', className, ...p }: ComponentProps<'button'> & { variant?: keyof typeof BUTTONS; size?: 'md' | 'sm' }) {
  return <button type="button" className={cn('inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-[background,filter] duration-150 motion-reduce:transition-none',
    size === 'md' ? 'h-9 px-4 text-sm' : 'h-7 px-3 text-xs', BUTTONS[variant], className)} {...p} />;
}

const TONES = {
  plain: 'border-fu-line bg-fu-hover text-fu-body',
  blue: 'border-fu-series-2/25 bg-fu-tint-2 text-fu-body',
  green: 'border-fu-positive/20 bg-fu-positive-soft text-fu-positive-text',
  red: 'border-fu-negative/20 bg-fu-negative-soft text-fu-negative-text',
  yellow: 'border-fu-warning/25 bg-fu-warning-soft text-fu-warning-text',
};
export type Tone = keyof typeof TONES;
export const Badge = ({ tone, children }: { tone: Tone; children: ReactNode }) =>
  <span className={cn('inline-flex h-[22px] shrink-0 items-center rounded-full border px-2 text-[11px] font-medium whitespace-nowrap', TONES[tone])}>{children}</span>;

const TINTS = ['bg-fu-tint-1', 'bg-fu-tint-2', 'bg-fu-tint-3', 'bg-fu-tint-4', 'bg-fu-tint-5'];
export function Avatar({ id, name, size = 24 }: { id: string; name: string; size?: number }) {
  return <span aria-hidden="true" title={name} style={{ width: size, height: size, fontSize: size * 0.45 }}
    className={cn('inline-flex shrink-0 items-center justify-center rounded-full font-medium text-fu-body', TINTS[Number.parseInt(id.slice(-4), 16) % TINTS.length])}>{name[0]}</span>;
}

/** An icon on a small soft tile. */
export const Tile = ({ icon: Icon, tone = 'plain', className }: { icon: LucideIcon; tone?: Tone; className?: string }) =>
  <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-fu-sm border', TONES[tone], className)}><Icon /></span>;

export const cardClass = 'min-w-0 rounded-fu-lg border border-fu-line bg-fu-surface shadow-fu-card';
export const Card = ({ title, note, children, className }: { title: string; note?: ReactNode; children: ReactNode; className?: string }) => (
  <section aria-label={title} className={cn(cardClass, 'flex flex-col p-4', className)}>
    <h2 className="text-[15px] leading-5 font-medium tracking-[-0.01em]">{title}</h2>
    {note && <p className="mt-1 text-xs leading-4 text-fu-muted">{note}</p>}
    <div className="mt-4">{children}</div>
  </section>
);

export const Empty = ({ children }: { children: ReactNode }) => <p className="rounded-fu-md bg-fu-sunken px-3 py-6 text-center text-[13px] text-fu-muted">{children}</p>;
export const Loading = ({ error }: { error?: string }) => <p role="status" className="p-4 text-sm text-fu-muted lg:px-6">{error ?? '読み込んでいます…'}</p>;
export const Stale = ({ error }: { error?: string }) => error ? <p role="alert" className="mb-4 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-sm text-fu-negative-text">最新の内容を読めませんでした：{error}</p> : null;

/** A pill meter, 0 to 1. The number it stands for is always written next to it. */
export const Meter = ({ value, tone }: { value: number; tone: 'red' | 'yellow' }) => (
  <span aria-hidden="true" className="block h-1.5 w-24 overflow-hidden rounded-full bg-fu-selected">
    <span style={{ width: `${value * 100}%` }} className={cn('block h-full rounded-full', tone === 'red' ? 'bg-fu-negative' : 'bg-fu-warning')} />
  </span>
);

/** One choice out of a few, as a row of segments. */
export function Segments<T extends string>({ label, value, options, onChange, className }: { label: string; value: T; options: { id: T; label: ReactNode }[]; onChange: (id: T) => void; className?: string }) {
  return (
    <div role="group" aria-label={label} className={cn('flex max-w-full overflow-x-auto rounded-fu-md bg-fu-selected p-0.5', className)}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={o.id === value} onClick={() => onChange(o.id)}
          className={cn('flex h-8 flex-1 items-center justify-center gap-1.5 rounded-fu-sm border px-3 text-[13px] font-medium whitespace-nowrap focus-visible:-outline-offset-2',
            o.id === value ? 'border-fu-line bg-fu-surface text-fu-ink shadow-fu-card' : 'border-transparent text-fu-muted hover:text-fu-ink')}>{o.label}</button>
      ))}
    </div>
  );
}

export const inputClass = 'h-9 w-full min-w-0 rounded-fu-sm border border-fu-line-strong bg-fu-surface px-2.5 text-sm text-fu-ink aria-invalid:border-fu-negative';
export const selectClass = cn(inputClass, 'w-auto rounded-full px-3');

export const SearchBox = ({ label, placeholder, value, onChange }: { label: string; placeholder: string; value: string; onChange: (v: string) => void }) => (
  <label className="flex h-9 min-w-0 items-center gap-2 rounded-full border border-fu-line-strong bg-fu-surface px-3 text-fu-muted focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-fu-accent">
    <Search /><input type="search" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} className="w-48 min-w-0 bg-transparent text-sm text-fu-ink outline-none" />
  </label>
);

/** Table look shared by the lists. */
export const table = {
  wrap: cn(cardClass, 'relative overflow-x-auto'), table: 'w-full text-left text-[13px]',
  head: 'h-10 bg-fu-sunken text-xs text-fu-muted', th: 'px-4 font-medium whitespace-nowrap', row: 'h-[60px] border-t border-fu-line', td: 'px-4',
};

/** Label + control + error. The error appears only after the field was left or the form was submitted. */
export function Field({ label, error, children }: { label: string; error?: string; children: (p: Record<string, unknown>) => ReactNode }) {
  const id = useId(); const [invalid, setInvalid] = useState(false);
  const check = (e: { currentTarget: EventTarget }) => setInvalid(!(e.currentTarget as HTMLInputElement).validity.valid);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] leading-4 font-medium text-fu-body">{label}</label>
      {children({ id, 'aria-label': label, onBlur: check, onInvalid: check, onInput: (e: { currentTarget: EventTarget }) => { if (invalid) check(e); },
        'aria-invalid': invalid || undefined, 'aria-describedby': invalid ? `${id}e` : undefined })}
      {invalid && <p id={`${id}e`} className="text-xs leading-4 text-fu-negative-text">エラー：{error ?? '入力してください。'}</p>}
    </div>
  );
}
/** Submit helper for noValidate forms: shows every error and moves to the first one. */
export const formOk = (f: HTMLFormElement) => { if (f.checkValidity()) return true; f.querySelector<HTMLElement>(':invalid:not(fieldset)')?.focus(); return false; };

export function Modal({ label, onClose, canClose, drawer, wide, children }: { label: string; onClose: () => void; canClose?: () => boolean; drawer?: boolean; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const may = useRef(canClose); may.current = canClose;
  useEffect(() => {
    const d = ref.current!; if (!d.open) d.showModal();
    const onCancel = (e: Event) => { if (e.target === d && may.current && !may.current()) e.preventDefault(); };
    const onClick = (e: MouseEvent) => { // Safari has no closedby: close on a click outside the box ourselves
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
      if (!may.current || may.current()) d.close();
    };
    d.addEventListener('cancel', onCancel);
    const fallback = !('closedBy' in HTMLDialogElement.prototype);
    if (fallback) d.addEventListener('click', onClick);
    return () => { d.removeEventListener('cancel', onCancel); if (fallback) d.removeEventListener('click', onClick); };
  }, []);
  return (
    <dialog ref={ref} {...{ closedby: 'any' }} aria-label={label} onClose={(e) => { if (e.target === ref.current) onClose(); }}
      className={cn('border border-fu-line bg-fu-surface shadow-fu-overlay', drawer ? 'drawer my-0 mr-0 ml-auto h-dvh w-[min(810px,100vw)] sm:my-2 sm:mr-2 sm:h-[calc(100dvh-16px)] sm:w-[min(810px,calc(100vw-16px))] sm:rounded-fu-xl' : wide ? 'm-auto w-[min(1040px,calc(100vw-24px))] overflow-hidden rounded-fu-xl' : 'm-auto w-[min(560px,calc(100vw-24px))] rounded-fu-xl')}>
      {children}
    </dialog>
  );
}
export const CloseButton = ({ onClick }: { onClick: () => void }) =>
  <button type="button" aria-label="閉じる" onClick={onClick} className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-fu-muted hover:bg-fu-hover hover:text-fu-ink"><X /></button>;

/** Bottom row of a form dialog: the server's refusal on the left, the buttons on the right. */
export const FormFooter = ({ error, busy, submit, onCancel }: { error: string; busy: boolean; submit: string; onCancel: () => void }) => (
  <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
    {error && <p role="alert" className="flex-1 text-xs text-fu-negative-text">{error}</p>}
    <Button onClick={onCancel}>やめる</Button><Button type="submit" variant="primary" disabled={busy}>{submit}</Button>
  </div>
);
