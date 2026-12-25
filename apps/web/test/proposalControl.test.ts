import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildProposalControlRequest, proposalControlAction } from '../src/lib/proposalControl.ts';

test('H1: the enabled-state stop button maps the selected stop kind to normal stop or incident escalation', () => {
  assert.equal(proposalControlAction('normal'), 'stop');
  assert.equal(proposalControlAction('incident'), 'escalate');
  const incident = buildProposalControlRequest(proposalControlAction('incident'), { reasonCode: 'INCIDENT_TEST' });
  assert.equal(incident.ok, true); if (!incident.ok) return;
  assert.deepEqual(incident.body, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' });
  assert.equal(incident.successMessage, '事故停止しました。');
  const normal = buildProposalControlRequest(proposalControlAction('normal'), { reasonCode: 'NORMAL_TEST' });
  assert.equal(normal.ok, true); if (!normal.ok) return;
  assert.deepEqual(normal.body, { enabled: false, stopKind: 'normal', reasonCode: 'NORMAL_TEST' });
  assert.equal(normal.successMessage, '通常停止しました。');
});

test('incident resume requires ledger acknowledgement and a reference; normal resume requires only a reason', () => {
  const missingAck = buildProposalControlRequest('resume-incident', { reasonCode: 'RESUME', incidentRef: 'PO-INC-20261225-01', ledgerAcknowledged: false });
  assert.equal(missingAck.ok, false); if (!missingAck.ok) assert.match(missingAck.error, /確認欄/);
  const missingRef = buildProposalControlRequest('resume-incident', { reasonCode: 'RESUME', incidentRef: '   ', ledgerAcknowledged: true });
  assert.equal(missingRef.ok, false); if (!missingRef.ok) assert.match(missingRef.error, /PO承認番号/);
  const resume = buildProposalControlRequest('resume-incident', { reasonCode: ' RESUME ', incidentRef: ' PO-INC-20261225-01 ', ledgerAcknowledged: true });
  assert.equal(resume.ok, true); if (!resume.ok) return;
  assert.deepEqual(resume.body, { enabled: true, reasonCode: 'RESUME', incidentRef: 'PO-INC-20261225-01', ledgerAcknowledged: true });
  const normal = buildProposalControlRequest('resume', { reasonCode: 'RESUME_NORMAL' });
  assert.equal(normal.ok, true); if (!normal.ok) return;
  assert.deepEqual(normal.body, { enabled: true, reasonCode: 'RESUME_NORMAL' });
  for (const action of ['stop', 'escalate', 'resume', 'resume-incident'] as const) {
    const empty = buildProposalControlRequest(action, { reasonCode: '  ', incidentRef: 'PO-INC-20261225-01', ledgerAcknowledged: true });
    assert.equal(empty.ok, false);
  }
});

test('H1/H2 component wiring: enabled button uses proposalControlAction, and action failures survive reload', () => {
  const source = readFileSync(new URL('../src/views/ProposalControlPanel.tsx', import.meta.url), 'utf8');
  assert.match(source, /submit\(proposalControlAction\(stopKind\)\)/, 'incident selection must send escalate, not a fixed stop');
  assert.doesNotMatch(source, /void submit\('stop'\)/, 'no fixed normal-stop call may remain on the enabled-state button');
  assert.match(source, /const \[actionError, setActionError\]/, 'operation errors must have a separate state from load errors');
  assert.match(source, /const load = useCallback\(async \(silent = false\)/, 'load must accept a silent/error-preserving mode');
  assert.match(source, /await load\(true\)/, 'a failed operation must reload without clearing its action error');
  assert.match(source, /\{actionError && <p role="alert"/, 'action error must remain visible');
});
