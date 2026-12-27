import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { APPLY_CONFIRMATION_WORDING, appliedNotice, applyBlockReason, proposalPanelDirty } from '../src/lib/proposalUi.ts';

const base = { tenantEnabled: true, syntheticValid: true, applyEnabled: true, busy: false, confirming: false, hasUnsavedEdits: false, parentUnsaved: false };

test('H4/L3: apply is blocked for parent deal edits, proposal edits, open confirmation or unavailable environment', () => {
  assert.equal(applyBlockReason(base), undefined);
  assert.match(applyBlockReason({ ...base, parentUnsaved: true }) ?? '', /商談フォーム・活動メモ・コメントに未保存/);
  assert.match(applyBlockReason({ ...base, hasUnsavedEdits: true }) ?? '', /未保存の編集・入力/);
  assert.match(applyBlockReason({ ...base, confirming: true }) ?? '', /適用確認中/);
  assert.match(applyBlockReason({ ...base, tenantEnabled: false }) ?? '', /停止中/);
  assert.match(applyBlockReason({ ...base, syntheticValid: false }) ?? '', /合成データ専用宣言/);
  assert.match(applyBlockReason({ ...base, applyEnabled: false }) ?? '', /適用専用フラグ/);
  assert.match(applyBlockReason({ ...base, busy: true }) ?? '', /処理中/);
});

test('M8: confirmation wording is the exact PO D16 wording', () => {
  assert.equal(APPLY_CONFIRMATION_WORDING, '内容を確認し、自分の操作として商談（またはタスク）に反映します。操作者と日時は記録されます。');
});

test('N12/M7 dirty tracking includes proposal text, human revision editor and confirmation; H3 reload failure is surfaced', () => {
  assert.equal(proposalPanelDirty({ editingId: null, text: '', applyConfirm: false }), false);
  assert.equal(proposalPanelDirty({ editingId: null, text: '  ', applyConfirm: false }), false);
  assert.equal(proposalPanelDirty({ editingId: 'p', text: '', applyConfirm: false }), true);
  assert.equal(proposalPanelDirty({ editingId: null, text: '入力', applyConfirm: false }), true);
  assert.equal(proposalPanelDirty({ editingId: null, text: '', applyConfirm: true }), true);
  assert.match(appliedNotice(false), /再読み込みに失敗/);
  assert.match(appliedNotice(true), /提案を適用しました/);
});

test('H3/H4/M7/M8/L3 component wiring remains connected', () => {
  const panel = readFileSync(new URL('../src/ui/ProposalPanel.tsx', import.meta.url), 'utf8');
  const drawer = readFileSync(new URL('../src/views/DealDrawer.tsx', import.meta.url), 'utf8');
  assert.match(panel, /APPLY_CONFIRMATION_WORDING/, 'confirmation dialog uses the shared exact wording');
  assert.match(panel, /checkParentUnsaved\?\.\(\)/, 'click-time check re-reads the parent DOM-backed unsaved state');
  assert.match(panel, /await onApplied\?\.\(\)/, 'successful apply refreshes the parent deal');
  assert.match(panel, /const editorOpen = editing && actionable;/, 'M7: editor remains mounted while tenant is stopped');
  assert.match(panel, /submitDisabledReason=/, 'M7: disabled submit reason is passed to the editor');
  assert.match(panel, /locked=\{confirming\}/, 'L3: card actions are locked while confirmation is open');
  assert.match(drawer, /<ProposalPanel[^>]*onApplied=\{reloadAfterProposalApply\}/, 'DealDrawer passes parent refresh callback');
  assert.match(drawer, /checkParentUnsaved=\{parentFormDirty\}/, 'DealDrawer exposes parent edit/note/comment dirty check');
  assert.match(panel, /\/proposals\/conflicts`,\s*\{\s*text:\s*submitted\s*\}\)/, 'conflict preflight omits replaceRevisionIds so previously confirmed IDs are preserved on re-confirmation');
});
