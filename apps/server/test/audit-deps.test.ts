import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluateAudit, evaluateLicenses, inspectVendorArtifacts, isLicenseAllowed, validateWaivers } from '../../../scripts/audit-deps.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

test('audit-deps passes on current repo vendor artifacts and empty waivers when no critical/high advisories exist', () => {
  const vendorCheck = inspectVendorArtifacts(REPO_ROOT);
  assert.equal(vendorCheck.ok, true, `vendor check failed: ${vendorCheck.errors.join('; ')}`);
  assert.ok(vendorCheck.checkedTarballs >= 12);
  assert.ok(vendorCheck.checkedChecksums >= 60);

  const waiverConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'security', 'audit-waivers.json'), 'utf8'));
  const res = evaluateAudit({
    auditReport: { advisories: { '1': { id: 1, github_advisory_id: 'GHSA-mod-1', module_name: 'uuid', severity: 'moderate', title: 'mod', findings: [] } } },
    waiverConfig,
    todayIso: '2026-12-28',
    vendorCheck,
  });
  assert.equal(res.ok, true, res.errors.join('; '));
  assert.equal(res.counts.moderate, 1);
  assert.equal(res.counts.high, 0);
  assert.equal(res.counts.critical, 0);
});

test('audit-deps fails on unwaived critical/high vulnerabilities including transitive and vendor paths', () => {
  const auditReport = {
    advisories: {
      '10': {
        id: 10,
        github_advisory_id: 'GHSA-crit-demo',
        module_name: 'bad-pkg',
        severity: 'critical',
        title: 'Critical demo vulnerability',
        findings: [{ paths: ['vendor__draflow__server>some-dep>bad-pkg'] }],
      },
      '11': {
        id: 11,
        github_advisory_id: 'GHSA-high-demo',
        module_name: 'other-pkg',
        severity: 'high',
        title: 'High demo vulnerability',
        findings: [{ paths: ['apps__server>indirect>other-pkg'] }],
      },
    },
  };
  const res = evaluateAudit({
    auditReport,
    waiverConfig: { policy: { criticalMaxDays: 7, highMaxDays: 30 }, waivers: [] },
    todayIso: '2026-12-28',
  });
  assert.equal(res.ok, false);
  assert.equal(res.uncovered.length, 2);
  assert.ok(res.errors.some((e) => e.includes('GHSA-crit-demo')));
  assert.ok(res.errors.some((e) => e.includes('GHSA-high-demo')));
});

test('audit-deps allows valid unexpired waivers within SLA and fails on expired or SLA-violating waivers even with zero advisories', () => {
  const validWaivers = {
    policy: { criticalMaxDays: 7, highMaxDays: 30 },
    waivers: [
      { advisoryId: 'GHSA-crit-ok', package: 'pkg-a', severity: 'critical', foundOn: '2026-12-28', expiresOn: '2027-01-04', reason: 'Upstream patch pending' },
      { advisoryId: 'GHSA-high-ok', package: 'pkg-b', severity: 'high', foundOn: '2026-12-28', expiresOn: '2027-01-27', reason: 'Not reachable; awaiting upgrade' },
    ],
  };
  const passRes = evaluateAudit({
    auditReport: {
      advisories: {
        '1': { id: 1, github_advisory_id: 'GHSA-crit-ok', module_name: 'pkg-a', severity: 'critical', title: 'crit', findings: [] },
        '2': { id: 2, github_advisory_id: 'GHSA-high-ok', module_name: 'pkg-b', severity: 'high', title: 'high', findings: [] },
      },
    },
    waiverConfig: validWaivers,
    todayIso: '2026-12-28',
  });
  assert.equal(passRes.ok, true, passRes.errors.join('; '));
  assert.equal(passRes.waived.length, 2);

  // Expired waiver MUST fail even when advisories is completely empty!
  const expiredRes = evaluateAudit({
    auditReport: { advisories: {} },
    waiverConfig: {
      policy: { criticalMaxDays: 7, highMaxDays: 30 },
      waivers: [
        { advisoryId: 'GHSA-old-1', package: 'pkg-old', severity: 'high', foundOn: '2026-11-01', expiresOn: '2026-12-01', reason: 'Old waiver' },
      ],
    },
    todayIso: '2026-12-28',
  });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.expiredWaivers.length, 1);
  assert.ok(expiredRes.errors.some((e) => e.includes('expired on 2026-12-01')));

  // Exceeding SLA (critical > 7d, high > 30d) or missing reason MUST fail validation.
  const badSla = validateWaivers({
    policy: { criticalMaxDays: 7, highMaxDays: 30 },
    waivers: [
      { advisoryId: 'GHSA-c8', package: 'p', severity: 'critical', foundOn: '2026-12-28', expiresOn: '2027-01-05', reason: 'too long' },
      { advisoryId: 'GHSA-h31', package: 'q', severity: 'high', foundOn: '2026-12-28', expiresOn: '2027-01-28', reason: '' },
    ],
  }, '2026-12-28');
  assert.equal(badSla.ok, false);
  assert.ok(badSla.errors.some((e) => e.includes('exceeds critical SLA max (7d)')));
  assert.ok(badSla.errors.some((e) => e.includes('exceeds high SLA max (30d)')));
  assert.ok(badSla.errors.some((e) => e.includes('reason is required')));
});

test('inspectVendorArtifacts catches SHA-256 mismatch and unlocked vendor dependencies', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rock-audit-vendor-'));
  try {
    fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n");
    const vdir = path.join(tmp, 'vendor', 'demo');
    fs.mkdirSync(vdir, { recursive: true });
    fs.writeFileSync(path.join(vdir, 'artifact.bin'), 'tampered');
    fs.writeFileSync(path.join(vdir, 'SHA256SUMS'), `${'0'.repeat(64)}  artifact.bin\n`);
    fs.writeFileSync(path.join(vdir, 'package.json'), JSON.stringify({
      name: '@rock/demo-vendor',
      dependencies: { 'untracked-npm-pkg': '^1.0.0' },
    }));
    const check = inspectVendorArtifacts(tmp);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.includes('SHA-256 mismatch')));
    assert.ok(check.errors.some((e) => e.includes('not listed under importers')));
    assert.ok(check.errors.some((e) => e.includes('untracked-npm-pkg')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-11b/C-11c: validateWaivers rejects future foundOn and evaluateLicenses enforces allowed list and reasoned exceptions', () => {
  const future = validateWaivers({
    policy: { criticalMaxDays: 7, highMaxDays: 30 },
    waivers: [
      { advisoryId: 'GHSA-future-1', package: 'pkg-f', severity: 'high', foundOn: '2027-01-05', expiresOn: '2027-01-20', reason: 'future date' },
    ],
  }, '2026-12-28');
  assert.equal(future.ok, false);
  assert.ok(future.errors.some((e) => e.includes('in the future')));

  // UTC/JST 1-day skew is tolerated.
  const skewOk = validateWaivers({
    policy: { criticalMaxDays: 7, highMaxDays: 30 },
    waivers: [
      { advisoryId: 'GHSA-jst-1', package: 'pkg-j', severity: 'high', foundOn: '2026-12-29', expiresOn: '2027-01-10', reason: 'jst morning' },
    ],
  }, '2026-12-28');
  assert.equal(skewOk.ok, true, skewOk.errors.join('; '));

  assert.equal(isLicenseAllowed('MIT', ['MIT']), true);
  assert.equal(isLicenseAllowed('(MIT OR GPL-3.0-or-later)', ['MIT']), true);
  assert.equal(isLicenseAllowed('(MIT AND ISC)', ['MIT', 'ISC']), true);
  assert.equal(isLicenseAllowed('(MIT OR GPL-3.0-only) AND Zlib', ['MIT', 'Zlib']), false);
  assert.equal(isLicenseAllowed('GPL-3.0-only', ['MIT']), false);

  const licFail = evaluateLicenses({ 'GPL-3.0-only': [{ name: 'evil-pkg' }] }, { allowed: ['MIT'], exceptions: [] });
  assert.equal(licFail.ok, false);
  assert.ok(licFail.errors.some((e) => e.includes('evil-pkg')));

  const licMissingReason = evaluateLicenses(
    { 'BlueOak-1.0.0': [{ name: 'sax' }] },
    { allowed: ['MIT'], exceptions: [{ name: 'sax', license: 'BlueOak-1.0.0', reason: '' }] },
  );
  assert.equal(licMissingReason.ok, false);
  assert.ok(licMissingReason.errors.some((e) => e.includes('reason')));

  const licOk = evaluateLicenses(
    { MIT: [{ name: 'a' }], 'BlueOak-1.0.0': [{ name: 'sax' }] },
    { allowed: ['MIT'], exceptions: [{ name: 'sax', license: 'BlueOak-1.0.0', reason: 'Permissive XML parser' }] },
  );
  assert.equal(licOk.ok, true, licOk.errors.join('; '));
  assert.equal(licOk.exceptionsUsed, 1);
});
