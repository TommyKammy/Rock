// Japanese dictionary and host renderers for Rock's non-standard activity event types.
// Standard comment/change/created entries are rendered by TimelineKit itself.
import type { EntryRendererHandle, EntryRendererRegistry, EntryRendererContext, TimelineDictionary } from '@timelinekit/element';
import type { ReadonlyTimelineEntry } from '@timelinekit/core';
import { ja } from '@timelinekit/element/locales/ja';

export const ROCK_TIMELINE_EVENT_TYPES = [
  'rock.call', 'rock.meeting', 'rock.email', 'rock.task', 'rock.quote', 'rock.document',
] as const;

export const rockTimelineDictionary: TimelineDictionary = Object.freeze({
  ...ja,
  'eventType.comment.created': 'メモ',
  'eventType.record.created': '商談作成',
  'eventType.record.fieldsChanged': '項目変更',
  'eventType.rock.call': '電話',
  'eventType.rock.meeting': '面談',
  'eventType.rock.email': 'メール',
  'eventType.rock.task': 'タスク',
  'eventType.rock.quote': '見積',
  'eventType.rock.document': '資料',
});

const HOST_CSS = [
  '.rock-tl-activity { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
  '.rock-tl-activity__summary { margin: 0; color: var(--timeline-muted, #6b6b6b); font-size: var(--timeline-meta-font-size, 11px); font-weight: 600; line-height: 1.45; }',
  '.rock-tl-activity__body { margin: 0; color: var(--timeline-text, #202020); font-size: var(--timeline-content-font-size, 13px); line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }',
].join('\n');

let hostSheet: CSSStyleSheet | null = null;

/**
 * TimelineKit calls renderer.mount() while the row is still detached, so the
 * host cannot reach the ShadowRoot from target.getRootNode() there. Call this
 * with element.shadowRoot after appending the element: the host sheet is
 * adopted after TimelineKit's own sheet and only styles our renderer output.
 */
export function adoptRockTimelineStyles(root: ShadowRoot): void {
  try {
    if (typeof CSSStyleSheet !== 'function' || typeof CSSStyleSheet.prototype.replaceSync !== 'function') return;
    if (!('adoptedStyleSheets' in root)) return;
    if (hostSheet === null) {
      hostSheet = new CSSStyleSheet();
      hostSheet.replaceSync(HOST_CSS);
    }
    if (!root.adoptedStyleSheets.includes(hostSheet)) {
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, hostSheet];
    }
  } catch {
    // Styling is best-effort; the summary/body text still renders without the host sheet.
  }
}

function activityBody(entry: ReadonlyTimelineEntry): string {
  if (entry.contentState !== 'visible') return '';
  const content = entry.content;
  if (content.kind !== 'activity' || content.body === undefined) return '';
  return content.body.format === 'plain' ? content.body.text : content.body.plainText;
}

function mountActivity(target: HTMLElement, entry: ReadonlyTimelineEntry, _context: EntryRendererContext): EntryRendererHandle {
  const wrap = document.createElement('div');
  wrap.className = 'rock-tl-activity';
  wrap.dataset.eventType = entry.eventType;
  const summary = document.createElement('p');
  summary.className = 'rock-tl-activity__summary';
  summary.textContent = entry.summary;
  wrap.append(summary);
  const text = activityBody(entry);
  if (text.length > 0) {
    const body = document.createElement('p');
    body.className = 'rock-tl-activity__body';
    body.textContent = text;
    wrap.append(body);
  }
  target.append(wrap);
  return { destroy() { wrap.remove(); } };
}

export const rockTimelineRenderers: EntryRendererRegistry = Object.freeze(
  Object.fromEntries(ROCK_TIMELINE_EVENT_TYPES.map((eventType) => [eventType, { mount: mountActivity }])),
);
