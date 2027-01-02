import { type FocusEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export type DrawerTabItem<T extends string> = {
  id: T;
  label: string;
  domId: string;
};

/**
 * Accessible horizontal tablist with manual activation (suitable when activating a tab fetches remote data).
 * ArrowLeft / ArrowRight / Home / End move focus and roving tabIndex independently of selection;
 * Enter / Space / click activate the focused tab. Leaving the tablist resets tabIndex to the selected tab.
 * Deliberately omits aria-controls; panels associate back via aria-labelledby.
 */
export function DrawerTabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  className,
}: {
  label: string;
  tabs: DrawerTabItem<T>[];
  value: T;
  onChange: (next: T) => void;
  className?: string;
}) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIdx = Math.max(0, tabs.findIndex((t) => t.id === value));
  const [focusedIdx, setFocusedIdx] = useState(selectedIdx);

  useEffect(() => {
    setFocusedIdx(selectedIdx);
  }, [selectedIdx, tabs.length]);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      setFocusedIdx(nextIdx);
      btnRefs.current[nextIdx]?.focus();
    }
  };

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) {
      setFocusedIdx(selectedIdx);
    }
  };

  const activeFocusIdx = focusedIdx >= 0 && focusedIdx < tabs.length ? focusedIdx : selectedIdx;

  return (
    <div
      role="tablist"
      aria-label={label}
      onBlur={onBlur}
      className={cn('flex shrink-0 gap-1 overflow-x-auto border-b border-fu-line bg-fu-surface px-5', className)}
    >
      {tabs.map((tab, idx) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(el) => { btnRefs.current[idx] = el; }}
            type="button"
            role="tab"
            id={tab.domId}
            aria-selected={selected}
            tabIndex={idx === activeFocusIdx ? 0 : -1}
            onFocus={() => setFocusedIdx(idx)}
            onClick={() => onChange(tab.id)}
            onKeyDown={(e) => onKeyDown(e, idx)}
            className={cn(
              'relative shrink-0 px-3 py-2.5 text-[13px] font-medium whitespace-nowrap text-fu-muted transition-colors hover:text-fu-ink focus-visible:-outline-offset-2',
              'after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b-2 after:border-transparent after:content-[""]',
              'aria-selected:text-fu-accent-text aria-selected:after:border-fu-accent',
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function DrawerTabPanel({
  labelledBy,
  active,
  className,
  children,
}: {
  labelledBy: string;
  active: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div role="tabpanel" aria-labelledby={labelledBy} hidden={!active} className={className}>
      {children}
    </div>
  );
}
