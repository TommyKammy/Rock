export const APPLY_CONFIRMATION_WORDING = '内容を確認し、自分の操作として商談（またはタスク）に反映します。操作者と日時は記録されます。';
export const PARENT_UNSAVED_REASON = '商談フォーム・活動メモ・コメントに未保存の編集があります。保存するか破棄してから適用してください。';

export type ApplyBlockInput = {
  tenantEnabled: boolean; syntheticValid: boolean; applyEnabled: boolean; busy: boolean;
  confirming: boolean; hasUnsavedEdits: boolean; parentUnsaved: boolean;
};

/** Shared gating for the proposal apply button and click-time rechecks (H4/L3). */
export function applyBlockReason(input: ApplyBlockInput): string | undefined {
  if (!input.tenantEnabled) return '提案機能がこのテナントでは停止中です。';
  if (!input.syntheticValid) return '合成データ専用宣言が有効ではありません。';
  if (!input.applyEnabled) return '適用専用フラグがOFFのため、この環境では適用できません。';
  if (input.busy) return 'ほかの操作を処理中です。';
  if (input.confirming) return '適用確認中です。確認ダイアログで「やめる」または「この内容で適用する」を選んでください。';
  if (input.parentUnsaved) return PARENT_UNSAVED_REASON;
  if (input.hasUnsavedEdits) return '未保存の編集・入力があるため適用できません。先に保存、作成、クリアするか編集をやめてください。';
  return undefined;
}

/** N12/M7: the parent drawer treats proposal draft text, a human revision editor and an open confirmation as unsaved. */
export function proposalPanelDirty(input: { editingId: string | null; text: string; applyConfirm: boolean }): boolean {
  return input.editingId !== null || input.text.trim().length > 0 || input.applyConfirm;
}

/** H3: applying a proposal requires a fresh parent deal; show a recovery message if that reload failed. */
export function appliedNotice(refreshed: boolean | void): string {
  return refreshed === false
    ? '提案は適用しましたが、商談の再読み込みに失敗しました。画面を再読み込みして現在の内容を確認してください。'
    : '提案を適用しました。商談・タスクの内容を確認してください。';
}
