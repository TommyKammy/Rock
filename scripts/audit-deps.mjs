#!/usr/bin/env node
// Dependency and vendored artifact vulnerability gate (Issue #26).
// Fails closed on:
// - Any Critical/High advisory (direct, transitive, or vendor-origin) not covered by a valid, unexpired waiver.
// - Any expired or invalid waiver entry (even if the advisory is no longer reported).
// - Vendor SHA-256 mismatch, missing license, bundled node_modules, or dependencies absent from pnpm-lock.yaml.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_POLICY = { criticalMaxDays: 7, highMaxDays: 30 };
const SELF_VENDOR_PREFIXES = ['@accesskit/', '@draflow/', '@timelinekit/'];

function parseIsoDateUtc(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
}

function diffDaysUtc(fromIso, toIso) {
  const fromMs = parseIsoDateUtc(fromIso);
  const toMs = parseIsoDateUtc(toIso);
  if (fromMs === null || toMs === null) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function todayIsoUtc() {
  return new Date().toISOString().slice(0, 10);
}

export function validateWaivers(waiverConfig, todayIso = todayIsoUtc()) {
  const errors = [];
  const activeWaivers = [];
  const expiredWaivers = [];

  if (!waiverConfig || typeof waiverConfig !== 'object' || Array.isArray(waiverConfig)) {
    return { ok: false, policy: DEFAULT_POLICY, activeWaivers, expiredWaivers, errors: ['audit-waivers.json must be a JSON object'] };
  }
  const policy = {
    criticalMaxDays: Number.isInteger(waiverConfig.policy?.criticalMaxDays) && waiverConfig.policy.criticalMaxDays > 0
      ? waiverConfig.policy.criticalMaxDays
      : DEFAULT_POLICY.criticalMaxDays,
    highMaxDays: Number.isInteger(waiverConfig.policy?.highMaxDays) && waiverConfig.policy.highMaxDays > 0
      ? waiverConfig.policy.highMaxDays
      : DEFAULT_POLICY.highMaxDays,
  };
  const todayMs = parseIsoDateUtc(todayIso);
  if (todayMs === null) {
    return { ok: false, policy, activeWaivers, expiredWaivers, errors: [`Invalid todayIso date: ${todayIso}`] };
  }
  if (!Array.isArray(waiverConfig.waivers)) {
    return { ok: false, policy, activeWaivers, expiredWaivers, errors: ['waivers must be an array'] };
  }

  for (let i = 0; i < waiverConfig.waivers.length; i += 1) {
    const w = waiverConfig.waivers[i];
    const label = `waivers[${i}]`;
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    const advisoryId = typeof w.advisoryId === 'string' ? w.advisoryId.trim() : '';
    const pkg = typeof w.package === 'string' ? w.package.trim() : '';
    const severity = typeof w.severity === 'string' ? w.severity.trim().toLowerCase() : '';
    const foundOn = typeof w.foundOn === 'string' ? w.foundOn.trim() : '';
    const expiresOn = typeof w.expiresOn === 'string' ? w.expiresOn.trim() : '';
    const reason = typeof w.reason === 'string' ? w.reason.trim() : '';

    if (!advisoryId) errors.push(`${label}: advisoryId is required`);
    if (!pkg) errors.push(`${label}: package is required`);
    if (severity !== 'critical' && severity !== 'high') errors.push(`${label}: severity must be "critical" or "high"`);
    if (!reason) errors.push(`${label}: reason is required`);

    const foundMs = parseIsoDateUtc(foundOn);
    const expiresMs = parseIsoDateUtc(expiresOn);
    if (foundMs === null) errors.push(`${label}: foundOn must be a valid YYYY-MM-DD date`);
    if (expiresMs === null) errors.push(`${label}: expiresOn must be a valid YYYY-MM-DD date`);
    if (foundMs !== null && expiresMs !== null) {
      const futureSpan = diffDaysUtc(todayIso, foundOn);
      if (futureSpan !== null && futureSpan > 1) {
        errors.push(`${label}: foundOn (${foundOn}) is in the future relative to ${todayIso}`);
      }
      if (expiresMs < foundMs) {
        errors.push(`${label}: expiresOn (${expiresOn}) must not precede foundOn (${foundOn})`);
      }
      const maxDays = severity === 'critical' ? policy.criticalMaxDays : policy.highMaxDays;
      const span = diffDaysUtc(foundOn, expiresOn);
      if (span !== null && (severity === 'critical' || severity === 'high') && span > maxDays) {
        errors.push(`${label}: waiver window (${span}d) exceeds ${severity} SLA max (${maxDays}d)`);
      }
      if (todayMs > expiresMs) {
        expiredWaivers.push({ advisoryId, package: pkg, severity, foundOn, expiresOn, reason });
        errors.push(`${label}: waiver expired on ${expiresOn} (${advisoryId} / ${pkg})`);
        continue;
      }
    }

    if (advisoryId && pkg && (severity === 'critical' || severity === 'high') && reason && foundMs !== null && expiresMs !== null && expiresMs >= foundMs) {
      activeWaivers.push({ advisoryId, package: pkg, severity, foundOn, expiresOn, reason });
    }
  }

  return { ok: errors.length === 0, policy, activeWaivers, expiredWaivers, errors };
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function findDirNamed(dir, targetName) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === targetName) out.push(full);
      else out.push(...findDirNamed(full, targetName));
    }
  }
  return out;
}

function isLockfileDependencyRecorded(lockText, pkgName) {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*'?${escaped}@[^':\\s]+'?\\s*:`, 'm').test(lockText);
}

function isLockfileImporterRecorded(lockText, relDir) {
  const escaped = relDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^  ${escaped}:\\s*$`, 'm').test(lockText);
}

function checkPackageDepsInLockfile(pkgJson, sourceLabel, lockText, errors) {
  const depSections = ['dependencies', 'optionalDependencies'];
  for (const section of depSections) {
    const deps = pkgJson[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.startsWith('file:')) {
        const tgzName = path.basename(spec);
        if (!lockText.includes(tgzName)) {
          errors.push(`vendor dep ${sourceLabel} -> ${name} (${spec}) missing from pnpm-lock.yaml`);
        }
        continue;
      }
      if (SELF_VENDOR_PREFIXES.some((p) => name.startsWith(p))) {
        if (!lockText.includes(name)) {
          errors.push(`vendor dep ${sourceLabel} -> ${name} missing from pnpm-lock.yaml`);
        }
        continue;
      }
      if (!isLockfileDependencyRecorded(lockText, name)) {
        errors.push(`vendor npm dep ${sourceLabel} -> ${name}@${spec} is not recorded in pnpm-lock.yaml`);
      }
    }
  }
  const bundled = pkgJson.bundledDependencies ?? pkgJson.bundleDependencies;
  if (Array.isArray(bundled) && bundled.length > 0) {
    errors.push(`vendor package ${sourceLabel} contains unaudited bundledDependencies: ${bundled.join(', ')}`);
  }
}

export function inspectVendorArtifacts(repoRoot) {
  const errors = [];
  const lockPath = path.join(repoRoot, 'pnpm-lock.yaml');
  if (!fs.existsSync(lockPath)) {
    return { ok: false, checkedTarballs: 0, checkedChecksums: 0, errors: ['pnpm-lock.yaml not found'] };
  }
  const lockText = fs.readFileSync(lockPath, 'utf8');

  let checkedChecksums = 0;
  let checkedTarballs = 0;
  const vendorDir = path.join(repoRoot, 'vendor');
  if (fs.existsSync(vendorDir)) {
    const allVendorFiles = walkFiles(vendorDir);
    // 1. Verify every SHA256SUMS manifest under vendor/.
    const checksumFiles = allVendorFiles.filter((f) => path.basename(f) === 'SHA256SUMS');
    for (const sumFile of checksumFiles) {
      const baseDir = path.dirname(sumFile);
      const lines = fs.readFileSync(sumFile, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (const line of lines) {
        const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
        if (!m) {
          errors.push(`Invalid SHA256SUMS line in ${path.relative(repoRoot, sumFile)}: ${line}`);
          continue;
        }
        const [, expectedHash, relTarget] = m;
        const targetPath = path.resolve(baseDir, relTarget);
        if (!fs.existsSync(targetPath)) {
          errors.push(`Missing checksum target ${path.relative(repoRoot, targetPath)} (from ${path.relative(repoRoot, sumFile)})`);
          continue;
        }
        const actualHash = sha256File(targetPath);
        checkedChecksums += 1;
        if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
          errors.push(`SHA-256 mismatch for ${path.relative(repoRoot, targetPath)}: expected ${expectedHash}, got ${actualHash}`);
        }
      }
    }

    // 2. Inspect every vendored tarball for package manifest, lockfile coverage, and unaudited node_modules.
    const tarballs = allVendorFiles.filter((f) => f.endsWith('.tgz'));
    for (const tgz of tarballs) {
      const rel = path.relative(repoRoot, tgz);
      checkedTarballs += 1;
      const listRes = spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8' });
      if (listRes.status !== 0) {
        errors.push(`Failed to list tarball ${rel}: ${listRes.stderr || listRes.error?.message || 'unknown error'}`);
        continue;
      }
      const entries = listRes.stdout.split(/\r?\n/).filter(Boolean);
      if (entries.some((e) => /(^|\/)node_modules(\/|$)/.test(e))) {
        errors.push(`Tarball ${rel} bundles unaudited node_modules/`);
      }
      const manifestEntry = entries.find((e) => e === 'package/package.json' || e === './package/package.json');
      if (!manifestEntry) {
        errors.push(`Tarball ${rel} is missing package/package.json`);
        continue;
      }
      const readRes = spawnSync('tar', ['-xOf', tgz, manifestEntry], { encoding: 'utf8' });
      if (readRes.status !== 0) {
        errors.push(`Failed to read ${manifestEntry} from ${rel}`);
        continue;
      }
      let pkgJson;
      try {
        pkgJson = JSON.parse(readRes.stdout);
      } catch {
        errors.push(`Invalid JSON in ${rel}:${manifestEntry}`);
        continue;
      }
      checkPackageDepsInLockfile(pkgJson, rel, lockText, errors);
    }

    // 3. Verify every workspace vendor/**/package.json is registered in pnpm-lock.yaml and its deps are locked.
    const vendorManifests = allVendorFiles.filter((f) => path.basename(f) === 'package.json' && !f.includes(`${path.sep}node_modules${path.sep}`));
    for (const mf of vendorManifests) {
      const relDir = path.relative(repoRoot, path.dirname(mf)).split(path.sep).join('/');
      const relFile = path.relative(repoRoot, mf).split(path.sep).join('/');
      if (!isLockfileImporterRecorded(lockText, relDir)) {
        errors.push(`Vendor workspace package ${relDir} is not listed under importers in pnpm-lock.yaml`);
      }
      let pkgJson;
      try {
        pkgJson = JSON.parse(fs.readFileSync(mf, 'utf8'));
      } catch {
        errors.push(`Invalid JSON in ${relFile}`);
        continue;
      }
      checkPackageDepsInLockfile(pkgJson, relFile, lockText, errors);
    }
  }

  // 4. Inspect apps/web/vendor/ for license and unexpected package.json / node_modules.
  const webVendorDir = path.join(repoRoot, 'apps', 'web', 'vendor');
  if (fs.existsSync(webVendorDir)) {
    const unexpectedNodeModules = findDirNamed(webVendorDir, 'node_modules');
    for (const nm of unexpectedNodeModules) {
      errors.push(`Unaudited node_modules found under ${path.relative(repoRoot, nm)}`);
    }
    const webVendorFiles = walkFiles(webVendorDir);
    const unexpectedManifests = webVendorFiles.filter((f) => path.basename(f) === 'package.json');
    for (const mf of unexpectedManifests) {
      const relDir = path.relative(repoRoot, path.dirname(mf)).split(path.sep).join('/');
      if (!isLockfileImporterRecorded(lockText, relDir)) {
        errors.push(`apps/web/vendor manifest ${relDir}/package.json is not tracked in pnpm-lock.yaml`);
      }
    }
    const nobitaDir = path.join(webVendorDir, 'nobita');
    if (fs.existsSync(nobitaDir) && !fs.existsSync(path.join(nobitaDir, 'LICENSE'))) {
      errors.push('apps/web/vendor/nobita/LICENSE is missing');
    }
  }

  return { ok: errors.length === 0, checkedTarballs, checkedChecksums, errors };
}

export function evaluateAudit({ auditReport, waiverConfig, todayIso = todayIsoUtc(), vendorCheck = { ok: true, checkedTarballs: 0, checkedChecksums: 0, errors: [] } }) {
  const errors = [];
  const waiverResult = validateWaivers(waiverConfig, todayIso);
  errors.push(...waiverResult.errors);
  if (!vendorCheck.ok) errors.push(...vendorCheck.errors);

  if (!auditReport || typeof auditReport !== 'object' || auditReport.error) {
    const msg = auditReport?.error?.summary || auditReport?.error?.message || 'invalid pnpm audit JSON report';
    return {
      ok: false,
      counts: { critical: 0, high: 0, moderate: 0, low: 0 },
      uncovered: [],
      waived: [],
      expiredWaivers: waiverResult.expiredWaivers,
      errors: [...errors, `Audit failed: ${msg}`],
    };
  }

  const advisories = Object.values(auditReport.advisories ?? {});
  const counts = { critical: 0, high: 0, moderate: 0, low: 0 };
  const uncovered = [];
  const waived = [];

  for (const adv of advisories) {
    const sev = String(adv.severity ?? '').toLowerCase();
    if (sev in counts) counts[sev] += 1;
    if (sev !== 'critical' && sev !== 'high') continue;

    const ghsa = String(adv.github_advisory_id ?? '').trim();
    const numericId = adv.id !== undefined ? String(adv.id) : '';
    const pkg = String(adv.module_name ?? '').trim();
    const paths = (adv.findings ?? []).flatMap((f) => f.paths ?? []).slice(0, 5);
    const matchingWaiver = waiverResult.activeWaivers.find((w) =>
      (w.advisoryId === ghsa || (numericId && w.advisoryId === numericId))
      && w.package === pkg
      && w.severity === sev,
    );
    const item = { advisoryId: ghsa || numericId, package: pkg, severity: sev, title: String(adv.title ?? ''), paths };
    if (matchingWaiver) {
      waived.push({ ...item, expiresOn: matchingWaiver.expiresOn, reason: matchingWaiver.reason });
    } else {
      uncovered.push(item);
      errors.push(`Uncovered ${sev.toUpperCase()} vulnerability: ${item.advisoryId} (${pkg}) - ${item.title}${paths.length ? ` [${paths[0]}]` : ''}`);
    }
  }

  return {
    ok: errors.length === 0,
    counts,
    uncovered,
    waived,
    expiredWaivers: waiverResult.expiredWaivers,
    errors,
  };
}

export function isLicenseAllowed(expr, allowedList) {
  if (typeof expr !== 'string') return false;
  const trimmed = expr.trim();
  if (!trimmed || !Array.isArray(allowedList) || allowedList.length === 0) return false;
  // Reject ambiguous mixed parenthesized expressions such as `(MIT OR X) AND Y`.
  if (/\(.*\bOR\b.*\)\s*AND|AND\s*\(.*\bOR\b/i.test(trimmed)) return false;
  const normalized = trimmed.replace(/[()]/g, '');
  return normalized.split(/\s+OR\s+/).some((branch) =>
    branch.split(/\s+AND\s+/).every((part) => allowedList.includes(part.trim())),
  );
}

export function evaluateLicenses(licenseMap, policyConfig) {
  const errors = [];
  if (!policyConfig || typeof policyConfig !== 'object' || !Array.isArray(policyConfig.allowed) || policyConfig.allowed.length === 0) {
    return { ok: false, totalPackages: 0, exceptionsUsed: 0, errors: ['license-policy.json must define a non-empty allowed array'] };
  }
  const exceptions = Array.isArray(policyConfig.exceptions) ? policyConfig.exceptions : [];
  for (let i = 0; i < exceptions.length; i += 1) {
    const ex = exceptions[i];
    if (!ex || typeof ex.name !== 'string' || !ex.name.trim() || typeof ex.license !== 'string' || !ex.license.trim() || typeof ex.reason !== 'string' || !ex.reason.trim()) {
      errors.push(`license-policy.json exceptions[${i}]: name, license, and reason are all required`);
    }
  }
  if (!licenseMap || typeof licenseMap !== 'object' || Array.isArray(licenseMap)) {
    return { ok: false, totalPackages: 0, exceptionsUsed: 0, errors: [...errors, 'Invalid pnpm licenses list JSON output'] };
  }

  let totalPackages = 0;
  let exceptionsUsed = 0;
  for (const [licenseExpr, pkgs] of Object.entries(licenseMap)) {
    if (!Array.isArray(pkgs)) continue;
    const okExpr = isLicenseAllowed(licenseExpr, policyConfig.allowed);
    for (const pkg of pkgs) {
      totalPackages += 1;
      if (okExpr) continue;
      const pkgName = String(pkg?.name ?? '').trim();
      const matched = exceptions.find((ex) => ex && ex.name === pkgName && ex.license === licenseExpr && ex.reason?.trim());
      if (matched) {
        exceptionsUsed += 1;
      } else {
        errors.push(`Disallowed prod license "${licenseExpr}" for package "${pkgName || 'unknown'}"`);
      }
    }
  }
  return { ok: errors.length === 0, totalPackages, exceptionsUsed, errors };
}

function runSelfTest() {
  const futureBad = validateWaivers({
    policy: DEFAULT_POLICY,
    waivers: [{ advisoryId: 'GHSA-future', package: 'p', severity: 'high', foundOn: '2099-01-01', expiresOn: '2099-01-10', reason: 'sample' }],
  }, '2026-12-28');
  if (futureBad.ok) throw new Error('audit-deps self-test failed: future foundOn must be rejected');
  if (isLicenseAllowed('GPL-3.0-only', ['MIT'])) throw new Error('audit-deps self-test failed: GPL must be rejected');
  if (isLicenseAllowed('(MIT OR GPL-3.0-only) AND Zlib', ['MIT', 'Zlib'])) throw new Error('audit-deps self-test failed: ambiguous mixed license must be rejected');
  if (!isLicenseAllowed('(MIT OR GPL-3.0-only)', ['MIT'])) throw new Error('audit-deps self-test failed: dual MIT OR GPL must be allowed');
}

function runCli() {
  runSelfTest();
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const waiverPath = path.join(repoRoot, 'security', 'audit-waivers.json');
  const licensePolicyPath = path.join(repoRoot, 'security', 'license-policy.json');
  let waiverConfig;
  let licensePolicy;
  try {
    waiverConfig = JSON.parse(fs.readFileSync(waiverPath, 'utf8'));
  } catch (err) {
    console.error(`[audit:deps] Failed to read ${path.relative(repoRoot, waiverPath)}:`, err instanceof Error ? err.message : err);
    process.exit(1);
  }
  try {
    licensePolicy = JSON.parse(fs.readFileSync(licensePolicyPath, 'utf8'));
  } catch (err) {
    console.error(`[audit:deps] Failed to read ${path.relative(repoRoot, licensePolicyPath)}:`, err instanceof Error ? err.message : err);
    process.exit(1);
  }

  const auditRes = spawnSync('pnpm', ['audit', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  let auditReport;
  try {
    auditReport = JSON.parse((auditRes.stdout ?? '').trim());
  } catch {
    console.error('[audit:deps] Failed to parse pnpm audit --json output.');
    if (auditRes.stderr) console.error(auditRes.stderr.trim());
    if (auditRes.error) console.error(auditRes.error.message);
    process.exit(1);
  }

  const licRes = spawnSync('pnpm', ['-r', 'licenses', 'list', '--prod', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  let licenseMap;
  try {
    licenseMap = JSON.parse((licRes.stdout ?? '').trim());
  } catch {
    console.error('[audit:deps] Failed to parse pnpm -r licenses list --prod --json output.');
    if (licRes.stderr) console.error(licRes.stderr.trim());
    if (licRes.error) console.error(licRes.error.message);
    process.exit(1);
  }

  const vendorCheck = inspectVendorArtifacts(repoRoot);
  const result = evaluateAudit({ auditReport, waiverConfig, todayIso: todayIsoUtc(), vendorCheck });
  const licCheck = evaluateLicenses(licenseMap, licensePolicy);
  const allErrors = [...result.errors, ...licCheck.errors];

  console.log(
    `[audit:deps] advisories: critical=${result.counts.critical} high=${result.counts.high} moderate=${result.counts.moderate} low=${result.counts.low} | waived=${result.waived.length} expiredWaivers=${result.expiredWaivers.length} | vendor(tarballs=${vendorCheck.checkedTarballs}, checksums=${vendorCheck.checkedChecksums}) | licenses(prod=${licCheck.totalPackages}, exceptions=${licCheck.exceptionsUsed})`,
  );
  if (allErrors.length > 0) {
    for (const e of allErrors) console.error(`[audit:deps] FAIL: ${e}`);
    process.exit(1);
  }
  console.log('[audit:deps] PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
