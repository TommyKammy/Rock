import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/** Shared header for every Settings category: accent icon tile, title, description and right-aligned actions. */
export function SettingsHeader({ icon: Icon, title, description, actions }: { icon: LucideIcon; title: string; description: ReactNode; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-fu-line px-5 py-5 sm:px-7">
      <div className="flex min-w-[min(100%,280px)] flex-1 items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-fu-sm border border-fu-accent/20 bg-fu-accent-soft text-fu-accent-text" aria-hidden="true"><Icon className="size-4" /></span>
        <div className="min-w-0">
          <h2 className="text-[17px] leading-6 font-medium tracking-[-0.01em] text-fu-ink">{title}</h2>
          <div className="mt-1 max-w-3xl text-[13px] leading-6 text-fu-muted">{description}</div>
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function SettingsBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('px-5 py-5 sm:px-7 sm:py-6', className)}>{children}</div>;
}
