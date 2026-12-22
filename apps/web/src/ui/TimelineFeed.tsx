// Self-contained React host for the TimelineKit <timeline-kit> Web Component.
// The deal drawer can mount this component for one deal; it owns its provider,
// context bootstrap, Japanese dictionary, host renderers and lifecycle.
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import '@timelinekit/element/define';
import type { TimelineKitElement } from '@timelinekit/element';
import { cn } from '@/lib/utils';
import { mountNobitaComposer } from '@/ui/NobitaField';
import {
  fetchTimelineContext,
  TimelineContextError,
  createRockTimelineProvider,
  TIMELINE_MESSAGES,
  type TimelineContextResponse,
} from '@/lib/timeline-provider';
import {
  adoptRockTimelineStyles,
  rockTimelineDictionary,
  rockTimelineRenderers,
} from '@/lib/timeline-renderers';

export type TimelineFeedProps = {
  dealId: string;
  /** Called after a comment submission commits (the feed also refreshes itself). */
  onChanged?: () => void;
  /** Initial page size; defaults to 8 and is capped at the API maximum (100). */
  pageSize?: number;
  /** Increment to refresh entries in place (keeps the composer and any unsent draft). */
  refreshToken?: number;
  /** Reports whether the TimelineKit composer holds unsent text, so the host can warn before closing. */
  onDraftChange?: (hasDraft: boolean) => void;
  className?: string;
};

const DEFAULT_PAGE_SIZE = 8;

// Loopo tokens are inherited into the open Shadow DOM as TimelineKit custom properties.
const FEED_THEME = {
  '--timeline-background': 'transparent',
  '--timeline-surface': 'var(--fu-surface)',
  '--timeline-text': 'var(--fu-ink)',
  '--timeline-muted': 'var(--fu-muted)',
  '--timeline-border': 'var(--fu-line)',
  '--timeline-accent': 'var(--fu-accent-text)',
  '--timeline-accent-soft': 'var(--fu-accent-soft)',
  '--timeline-on-accent': '#ffffff',
  '--timeline-internal-background': 'var(--fu-accent-soft)',
  '--timeline-control-border': 'var(--fu-line-strong)',
  '--timeline-radius': '14px',
  '--timeline-font-family': 'var(--fu-font)',
  '--timeline-content-font-size': '13.5px',
  '--timeline-meta-font-size': '11px',
  '--timeline-composer-min-height': '64px',
} as CSSProperties;

type ContextState =
  | { phase: 'loading' }
  | { phase: 'ready'; context: TimelineContextResponse }
  | { phase: 'error'; message: string };

export function TimelineFeed({ dealId, onChanged, pageSize = DEFAULT_PAGE_SIZE, refreshToken, onDraftChange, className }: TimelineFeedProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const elementRef = useRef<TimelineKitElement | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const [state, setState] = useState<ContextState>({ phase: 'loading' });
  const size = Math.min(100, Math.max(1, Number.isFinite(pageSize) ? Math.trunc(pageSize) : DEFAULT_PAGE_SIZE));

  // Step 1: learn the server's opaque TimelineKit scope (tenant + canonical deal id) and posting capabilities.
  useEffect(() => {
    const abort = new AbortController();
    setState({ phase: 'loading' });
    fetchTimelineContext(dealId, abort.signal).then(
      (context) => { if (!abort.signal.aborted) setState({ phase: 'ready', context }); },
      (error: unknown) => {
        if (abort.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return;
        setState({ phase: 'error', message: error instanceof TimelineContextError ? error.message : TIMELINE_MESSAGES.unavailable });
      },
    );
    return () => abort.abort();
  }, [dealId]);

  const context = state.phase === 'ready' ? state.context : null;
  const tenantId = context?.scope.tenantId;
  const subjectType = context?.scope.subject.type;
  const subjectId = context?.scope.subject.id;
  const viewerKey = context?.viewerKey;

  // Step 2: create <timeline-kit>, configure before append, attach listeners before append, destroy on cleanup.
  useEffect(() => {
    const container = hostRef.current;
    if (container === null || tenantId === undefined || subjectType === undefined || subjectId === undefined || viewerKey === undefined) return undefined;

    const element = document.createElement('timeline-kit');
    let previousSubmissionPhase = 'editing';
    const onStateChange: EventListener = (event) => {
      const detail = (event as CustomEvent<{ submissionPhase?: string } | null>).detail;
      const nextPhase = detail?.submissionPhase ?? 'editing';
      // The standard composer transitions through sending -> committed after a saved comment.
      if (nextPhase === 'committed' && previousSubmissionPhase !== 'committed') onChangedRef.current?.();
      previousSubmissionPhase = nextPhase;
    };
    element.addEventListener('timeline-state-change', onStateChange);
    const onDraftState: EventListener = (event) => {
      const detail = (event as CustomEvent<{ hasDraft?: boolean } | null>).detail;
      onDraftChangeRef.current?.(detail?.hasDraft === true);
    };
    element.addEventListener('timeline-draft-state', onDraftState);

    const provider = createRockTimelineProvider(dealId);
    element.configure({
      provider,
      context: { scope: { tenantId, subject: { type: subjectType, id: subjectId } }, viewerKey },
      createSubmissionId: () => crypto.randomUUID(),
      dictionary: rockTimelineDictionary,
      renderers: rockTimelineRenderers,
      pageSize: size,
      locale: 'ja-JP',
      timeZone: 'Asia/Tokyo',
      theme: 'light',
      density: 'compact',
      controls: { filter: true, refresh: true, details: false },
      onComposerMount: mountNobitaComposer,
    });
    container.append(element);
    elementRef.current = element;
    // Host renderer styles are adopted after connection because rows mount while detached.
    if (element.shadowRoot !== null) adoptRockTimelineStyles(element.shadowRoot);

    return () => {
      elementRef.current = null;
      element.removeEventListener('timeline-state-change', onStateChange);
      element.removeEventListener('timeline-draft-state', onDraftState);
      element.destroy();
      element.remove();
    };
  }, [dealId, tenantId, subjectType, subjectId, viewerKey, size]);

  // Refresh in place instead of remounting <timeline-kit>: the element keeps the composer and unsent text.
  useEffect(() => {
    if (refreshToken !== undefined) elementRef.current?.refresh();
  }, [refreshToken]);

  return (
    <section className={cn('rock-timeline-feed min-w-0', className)} aria-label="活動履歴">
      {state.phase === 'error' ? (
        <p role="alert" className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-[13px] leading-5 text-fu-body">{state.message}</p>
      ) : state.phase === 'loading' ? (
        <p role="status" className="py-4 text-[13px] text-fu-muted">活動履歴を読み込んでいます…</p>
      ) : (
        <div ref={hostRef} className="rock-timeline-host min-w-0" style={FEED_THEME} data-testid="rock-timeline-host" />
      )}
    </section>
  );
}

export default TimelineFeed;
