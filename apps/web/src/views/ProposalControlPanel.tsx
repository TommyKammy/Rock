import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import { buildProposalControlRequest, proposalControlAction, type ProposalControlAction } from '@/lib/proposalControl';
import { when } from '@/lib/format';
import { Badge, Button, Loading, inputClass } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

type ControlState = {
  enabled: boolean; updatedAt: string | null; reasonCode: string | null;
  stopKind: 'normal' | 'incident' | null; stoppedAt: string | null; stoppedBy: string | null; incidentRef: string | null;
};

/** D42: minimal administrator screen for proposal stop/resume.
 *  Incident stops are immediate and need no reference; resuming one requires a different designated admin,
 *  a strict PO-INC-YYYYMMDD-NN reference and an explicit ledger acknowledgement. */
export function ProposalControlPanel() {
  const [state, setState] = useState<ControlState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [reasonCode, setReasonCode] = useState('');
  const [stopKind, setStopKind] = useState<'normal' | 'incident'>('normal');
  const [incidentRef, setIncidentRef] = useState('');
  const [ledgerAcknowledged, setLedgerAcknowledged] = useState(false);
  const [busy, setBusy] = useState('');
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  // H2: passive/silent reloads never erase an operation error. Only an explicit reload resets loadError.
  const load = useCallback(async (silent = false) => {
    if (!silent) { setLoadError(''); setActionError(''); }
    setUnavailable(false);
    try {
      setState(await api<ControlState>('GET', '/proposal-control'));
      setLoadError('');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) { setState(null); setUnavailable(true); return; }
      const message = e instanceof Error ? e.message : '状態を読み込めませんでした。';
      if (silent) setActionError((prev) => prev || message);
      else { setState(null); setLoadError(message); }
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const submit = async (action: ProposalControlAction) => {
    if (busy) return;
    const request = buildProposalControlRequest(action, { reasonCode, incidentRef, ledgerAcknowledged });
    if (!request.ok) { setActionError(request.error); return; }
    setBusy(action); setActionError(''); setLoadError(''); setNotice('');
    try {
      const next = await api<ControlState>('PUT', '/proposal-control', request.body);
      setState(next); setReasonCode(''); setIncidentRef(''); setLedgerAcknowledged(false); setStopKind('normal');
      setNotice(request.successMessage);
    } catch (e) {
      // Keep the server's fixed-code explanation (403/409/422) visible while refreshing the surrounding state.
      setActionError(e instanceof Error ? e.message : '操作できませんでした。');
      await load(true);
    } finally { setBusy(''); }
  };

  const enabled = state?.enabled === true;
  const incident = !enabled && state?.stopKind === 'incident';
  const normalStopped = !enabled && state?.stopKind !== 'incident';

  return (
    <section className="min-w-0">
      <SettingsHeader icon={ShieldCheck} title="提案機能の停止・再開" description="保存済み提案のテナント制御です（ADR-0007 D14・D33・D36・D42）。停止は通常と事故の2区分で、緊急停止はAIゲートウェイ側の別機能です。事故停止からの再開は、停止した管理者とは別の指名管理者がPO事故台帳で承認者・承認日時を確認して行います。" actions={<Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => void load()}><RefreshCw className="size-3.5" />状態を更新</Button>} />
      <SettingsBody>
        {unavailable && <p role="status" className="rounded-fu-md border border-fu-line bg-fu-sunken px-3 py-2.5 text-xs leading-5 text-fu-muted">提案機能はこの環境では無効です（ROCK_P0_3_PROPOSALS_ENABLEDがOFF）。提案APIも無効になるため、環境フラグをOFFにする前に停止状態が必要な場合は、先にこの画面で操作するか、環境フラグONのままHTTP APIで操作してください。</p>}
        {actionError && <p role="alert" className="mb-4 rounded-fu-md bg-fu-negative-soft px-3 py-2.5 text-xs leading-5 text-fu-negative-text">{actionError}</p>}
        {loadError && !actionError && <p role="alert" className="mb-4 rounded-fu-md bg-fu-negative-soft px-3 py-2.5 text-xs leading-5 text-fu-negative-text">{loadError}</p>}
        {notice && <p role="status" className="mb-4 rounded-fu-md bg-fu-positive-soft px-3 py-2.5 text-xs leading-5 text-fu-positive-text">{notice}</p>}
        {!state ? (!unavailable && <Loading error={loadError} />) : (
          <div className="space-y-5">
            <div className="rounded-fu-md border border-fu-line p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={enabled ? 'green' : incident ? 'red' : 'yellow'}>{enabled ? '稼働中' : incident ? '事故停止中' : '通常停止中'}</Badge>
                {state.reasonCode && <span className="text-xs text-fu-muted">理由コード: {state.reasonCode}</span>}
              </div>
              <dl className="mt-3 grid gap-1 text-xs leading-5 text-fu-muted sm:grid-cols-2">
                <div><dt className="inline">最終更新: </dt><dd className="inline">{state.updatedAt ? when(state.updatedAt) : '—'}</dd></div>
                {state.stoppedAt && <div><dt className="inline">停止日時: </dt><dd className="inline">{when(state.stoppedAt)}</dd></div>}
                {state.stoppedBy && <div><dt className="inline">停止した管理者ID: </dt><dd className="inline break-all font-mono">{state.stoppedBy}</dd></div>}
                {state.incidentRef && <div><dt className="inline">使用済みPO承認番号: </dt><dd className="inline font-mono">{state.incidentRef}</dd></div>}
              </dl>
              {incident && <p className="mt-2 text-xs leading-5 text-fu-warning-text">事故停止中です。通常停止へ変更することはできません。再開には停止した管理者とは別の指名管理者による操作と、未使用のPO承認番号が必要です。</p>}
            </div>

            {(enabled || normalStopped) && (
              <div className="rounded-fu-md border border-fu-line p-4">
                <h3 className="text-sm font-medium">{enabled ? '停止する' : '通常停止から再開する'}</h3>
                <div className="mt-3 grid gap-3">
                  <label className="text-xs leading-5 text-fu-muted">理由コード（必須・英大文字開始の英大文字/数字/アンダースコア64文字以内、例: SYNTHETIC_STOP）
                    <input aria-label="提案機能の操作理由コード" type="text" value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} maxLength={64} autoComplete="off" disabled={Boolean(busy)} className={inputClass + ' mt-1'} placeholder="SYNTHETIC_STOP" />
                  </label>
                  {enabled && (
                    <fieldset className="grid gap-1.5 text-xs leading-5 text-fu-body">
                      <legend className="text-fu-muted">停止区分</legend>
                      <label className="flex items-start gap-2"><input type="radio" name="proposal-stop-kind" checked={stopKind === 'normal'} onChange={() => setStopKind('normal')} disabled={Boolean(busy)} /><span><span className="font-medium">通常停止</span> — このテナントの提案生成・修正・適用を止めます。後から通常再開できます。</span></label>
                      <label className="flex items-start gap-2"><input type="radio" name="proposal-stop-kind" checked={stopKind === 'incident'} onChange={() => setStopKind('incident')} disabled={Boolean(busy)} /><span><span className="font-medium">事故停止（即時・番号なし）</span> — 誤適用等の事故時に直ちに止めます。再開は別の指名管理者とPO承認番号が必要です。通常停止へ格下げできません。</span></label>
                    </fieldset>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {enabled ? (
                      <Button type="button" size="sm" variant={stopKind === 'incident' ? 'outline' : 'primary'} disabled={Boolean(busy) || !reasonCode.trim()} onClick={() => { if (window.confirm(stopKind === 'incident' ? '事故停止を実行しますか？直ちに提案の生成・修正・適用が止まり、再開には別の指名管理者とPO承認番号が必要になります。' : '通常停止を実行しますか？提案の生成・修正・適用が止まります。')) void submit(proposalControlAction(stopKind)); }}>{busy === 'stop' || busy === 'escalate' ? '停止中…' : stopKind === 'incident' ? '事故停止を実行' : '通常停止を実行'}</Button>
                    ) : (
                      <>
                        <Button type="button" size="sm" variant="primary" disabled={Boolean(busy) || !reasonCode.trim()} onClick={() => void submit('resume')}>{busy === 'resume' ? '再開中…' : '通常停止から再開'}</Button>
                        <Button type="button" size="sm" variant="outline" className="text-fu-negative-text" disabled={Boolean(busy) || !reasonCode.trim()} onClick={() => { if (window.confirm('通常停止を事故停止へエスカレーションしますか？再開には別の指名管理者とPO承認番号が必要になります。')) void submit('escalate'); }}>{busy === 'escalate' ? '事故停止中…' : '事故停止へ切り替え'}</Button>
                      </>
                    )}
                  </div>
                  {enabled && stopKind === 'normal' && <p className="text-[11px] leading-4 text-fu-muted">事故停止へ切り替える場合は、上の「事故停止」を選んで実行します。</p>}
                </div>
              </div>
            )}

            {incident && (
              <div className="rounded-fu-md border border-fu-warning/30 bg-fu-warning-soft p-4">
                <h3 className="text-sm font-medium text-fu-warning-text">事故停止を再開する（別の指名管理者・PO承認番号必須）</h3>
                <p className="mt-1 text-xs leading-5 text-fu-warning-text">PO事故台帳で当該事故の承認者・承認日時を確認してから入力してください。番号は1回だけ使用できます。承認者名は台帳に記録し、この画面には入力しません。</p>
                <div className="mt-3 grid gap-3">
                  <label className="text-xs leading-5 text-fu-warning-text">PO承認番号（PO-INC-YYYYMMDD-NN・JSTの実在日で当日以前、NNは01〜99）
                    <input aria-label="PO事故承認番号" type="text" value={incidentRef} onChange={(e) => setIncidentRef(e.target.value)} maxLength={22} autoComplete="off" disabled={Boolean(busy)} className={inputClass + ' mt-1 font-mono'} placeholder="PO-INC-20261225-01" />
                  </label>
                  <label className="flex items-start gap-2 text-xs leading-5 text-fu-warning-text"><input type="checkbox" checked={ledgerAcknowledged} onChange={(e) => setLedgerAcknowledged(e.target.checked)} disabled={Boolean(busy)} /><span>PO事故台帳で、承認者・承認日時・対象事故を確認済みです。</span></label>
                  <label className="text-xs leading-5 text-fu-warning-text">理由コード（必須・例: INCIDENT_RESUMED）
                    <input aria-label="事故停止再開の理由コード" type="text" value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} maxLength={64} autoComplete="off" disabled={Boolean(busy)} className={inputClass + ' mt-1'} placeholder="INCIDENT_RESUMED" />
                  </label>
                  <div><Button type="button" size="sm" variant="primary" disabled={Boolean(busy) || !reasonCode.trim() || !incidentRef.trim() || !ledgerAcknowledged} onClick={() => { if (window.confirm('PO承認番号 ' + incidentRef.trim() + ' を使用して事故停止を再開しますか？この番号は再利用できません。')) void submit('resume-incident'); }}>{busy === 'resume-incident' ? '再開中…' : '事故停止を再開'}</Button></div>
                </div>
              </div>
            )}
          </div>
        )}
      </SettingsBody>
    </section>
  );
}
