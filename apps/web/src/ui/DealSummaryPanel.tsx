// ADR-0009 Stage 1: Non-persisted, plain-text deal summary panel with strict citation handling.
// Never uses dangerouslySetInnerHTML, Markdown parsing, auto-linking, or browser storage.
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/ui/kit';

export type SummaryCitationRef =
  | { ref: string; kind: 'deal_field'; label: string }
  | { ref: string; kind: 'note_document'; docId: string; label: string }
  | { ref: string; kind: 'deal_event'; eventId: string; eventKind: string; label: string };

export type SummaryItemOut = {
  text: string;
  refs: SummaryCitationRef[];
  droppedInvalidRefCount: number;
};

export type DealSummaryResponse = {
  requestId: string;
  aiGenerated: boolean;
  generatedAt: string;
  model: string;
  reasoningEffort: string;
  counts: {
    readableTotal: number;
    sent: number;
    excluded: number;
    excludedManifest: number;
    excludedPolicy: number;
    excludedOversized: number;
    excludedTruncated: number;
  };
  invalidRefTotalDropped: number;
  sections: {
    timeline: SummaryItemOut[];
    agreements: SummaryItemOut[];
    openIssues: SummaryItemOut[];
    notInRecords: SummaryItemOut[];
  };
};

type Props = {
  dealId: string;
  userId: string;
  onOpenDocument: (docId: string) => void;
  onFocusActivity: (eventId: string) => void;
};

const SECTION_LABELS: ReadonlyArray<readonly [keyof DealSummaryResponse['sections'], string]> = [
  ['timeline', 'これまでの経緯'],
  ['agreements', '合意したこと'],
  ['openIssues', '残っている課題'],
  ['notInRecords', '記録にないこと'],
];

const formatTime = (iso: string) => {
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Tokyo',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
};

export function DealSummaryPanel({ dealId, userId, onOpenDocument, onFocusActivity }: Props) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState<DealSummaryResponse | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  // Clear in-memory summary and cancel in-flight request whenever deal, user, or mount changes.
  useEffect(() => {
    const seq = ++reqSeqRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    setSummary(null);
    setError('');
    setBusy(false);
    setAvailable(false);
    let alive = true;
    api<{ available: boolean }>('GET', `/deals/${dealId}/summary/availability`).then(
      (res) => { if (alive && seq === reqSeqRef.current) setAvailable(res.available === true); },
      () => { if (alive && seq === reqSeqRef.current) setAvailable(false); },
    );
    return () => {
      alive = false;
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [dealId, userId]);

  if (!available) return null;

  const generate = async () => {
    const seq = ++reqSeqRef.current;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError('');
    setSummary(null);
    try {
      const res = await api<DealSummaryResponse>('POST', `/deals/${dealId}/summary`, {}, ac.signal);
      if (seq !== reqSeqRef.current || ac.signal.aborted) return;
      setSummary(res);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || seq !== reqSeqRef.current) return;
      setError((e as Error)?.message || '要約の取得に失敗しました。');
    } finally {
      if (seq === reqSeqRef.current) {
        setBusy(false);
        abortRef.current = null;
      }
    }
  };

  const cancel = () => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setSummary(null);
    setError('');
  };

  const clear = () => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setSummary(null);
    setError('');
  };

  return (
    <section
      aria-label="商談の経緯の要約（AI）"
      className="mt-4 rounded-fu-md border border-fu-line bg-fu-sunken/40 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">経緯を要約（AI・試行）</h3>
          <p className="mt-0.5 text-[11px] text-fu-muted">
            承認済みの合成データ（合成の人名・会社名を含む）を OpenAI API へ外部送信します（不正利用監視記録は最長 30 日保持）。要約は保存しません。待機中も商談の編集を続けられます。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {busy ? (
            <Button type="button" size="sm" variant="outline" onClick={cancel}>中止</Button>
          ) : (
            <Button type="button" size="sm" variant="primary" onClick={() => void generate()}>経緯を要約</Button>
          )}
          {summary && !busy && (
            <Button type="button" size="sm" variant="outline" onClick={clear}>閉じる</Button>
          )}
        </div>
      </div>

      {busy && (
        <p role="status" className="mt-2 text-xs text-fu-muted">AIが経緯を要約しています…</p>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>
      )}

      {summary && (
        <div className="mt-3 space-y-3 border-t border-fu-line pt-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fu-muted">
            {summary.counts.sent > 0 && (
              <>
                <span className="rounded bg-fu-accent-soft px-1.5 py-0.5 font-medium text-fu-accent-text">AIが作成</span>
                <span>作成時刻：{formatTime(summary.generatedAt)}</span>
                <span>モデル：{summary.model}</span>
              </>
            )}
            <span>
              閲覧可能 {summary.counts.readableTotal}件 / 送信 {summary.counts.sent}件 / 除外 {summary.counts.excluded}件
            </span>
            {summary.counts.excludedOversized > 0 && (
              <span>長すぎるため除外 {summary.counts.excludedOversized}件</span>
            )}
            {(summary.counts.excludedTruncated ?? 0) > 0 && (
              <span>容量超過で除外 {summary.counts.excludedTruncated}件</span>
            )}
          </div>

          {summary.invalidRefTotalDropped > 0 && (
            <p role="status" className="rounded-fu-md bg-fu-warning-soft px-2.5 py-1.5 text-[11px] text-fu-body">
              無効な出典番号 {summary.invalidRefTotalDropped}件を除外しました。
            </p>
          )}

          {summary.counts.sent === 0 ? (
            <p className="text-xs text-fu-muted">送信対象の記録がないため、AI呼び出しを行っていません。</p>
          ) : (
            <div className="space-y-3">
              {SECTION_LABELS.map(([key, title]) => {
                const items = summary.sections[key];
                return (
                  <div key={key}>
                    <h4 className="text-xs font-medium text-fu-ink">{title}</h4>
                    {items.length === 0 ? (
                      <p className="mt-1 text-xs text-fu-muted">該当なし</p>
                    ) : (
                      <ul className="mt-1 space-y-1.5">
                        {items.map((item, idx) => (
                          <li key={idx} className="rounded-fu-md border border-fu-line bg-fu-surface px-2.5 py-2 text-xs leading-5 text-fu-body">
                            <p className="whitespace-pre-wrap break-words">{item.text}</p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              {item.refs.length === 0 ? (
                                <span className="rounded bg-fu-sunken px-1.5 py-0.5 text-[11px] text-fu-muted">出典なし</span>
                              ) : (
                                item.refs.map((ref) => {
                                  if (ref.kind === 'deal_field') {
                                    return (
                                      <span key={ref.ref} className="rounded border border-fu-line bg-fu-sunken px-1.5 py-0.5 text-[11px] text-fu-muted">
                                        {ref.ref}：{ref.label}
                                      </span>
                                    );
                                  }
                                  if (ref.kind === 'note_document') {
                                    return (
                                      <button
                                        key={ref.ref}
                                        type="button"
                                        onClick={() => onOpenDocument(ref.docId)}
                                        className="rounded border border-fu-line-strong bg-fu-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-fu-accent-text hover:brightness-95"
                                      >
                                        {ref.ref}：{ref.label}
                                      </button>
                                    );
                                  }
                                  return (
                                    <button
                                      key={ref.ref}
                                      type="button"
                                      onClick={() => onFocusActivity(ref.eventId)}
                                      className="rounded border border-fu-line-strong bg-fu-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-fu-accent-text hover:brightness-95"
                                    >
                                      {ref.ref}：{ref.label}
                                    </button>
                                  );
                                })
                              )}
                              {item.droppedInvalidRefCount > 0 && (
                                <span className="text-[11px] text-fu-muted">（無効な出典 {item.droppedInvalidRefCount}件を除外）</span>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default DealSummaryPanel;
