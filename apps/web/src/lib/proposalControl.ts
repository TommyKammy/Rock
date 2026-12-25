export type ProposalControlAction = 'stop' | 'escalate' | 'resume' | 'resume-incident';
export type ProposalControlInput = { reasonCode: string; incidentRef?: string; ledgerAcknowledged?: boolean };
export type ProposalControlRequest =
  | { ok: true; body: Record<string, unknown>; successMessage: string }
  | { ok: false; error: string };

/** H1 regression guard: the enabled-state button must use the selected stop kind, never a fixed normal stop. */
export function proposalControlAction(stopKind: 'normal' | 'incident'): 'stop' | 'escalate' {
  return stopKind === 'incident' ? 'escalate' : 'stop';
}

/** Builds exactly the PUT /proposal-control payload for an explicit administrator action. */
export function buildProposalControlRequest(action: ProposalControlAction, input: ProposalControlInput): ProposalControlRequest {
  const reason = (input.reasonCode ?? '').trim();
  if (!reason) return { ok: false, error: '理由コードを入力してください。' };
  if (action === 'stop') return { ok: true, body: { enabled: false, stopKind: 'normal', reasonCode: reason }, successMessage: '通常停止しました。' };
  if (action === 'escalate') return { ok: true, body: { enabled: false, stopKind: 'incident', reasonCode: reason }, successMessage: '事故停止しました。' };
  if (action === 'resume-incident') {
    if (!input.ledgerAcknowledged) return { ok: false, error: 'PO事故台帳で承認者・承認日時を確認したうえで、確認欄にチェックしてください。' };
    const incidentRef = (input.incidentRef ?? '').trim();
    if (!incidentRef) return { ok: false, error: 'PO承認番号（PO-INC-YYYYMMDD-NN）を入力してください。' };
    return { ok: true, body: { enabled: true, reasonCode: reason, incidentRef, ledgerAcknowledged: true }, successMessage: '事故停止から再開しました。' };
  }
  return { ok: true, body: { enabled: true, reasonCode: reason }, successMessage: '通常停止から再開しました。' };
}
