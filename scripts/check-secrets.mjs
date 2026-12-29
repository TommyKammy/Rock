#!/usr/bin/env node
// Composable Core Standard v1.0 C-09a secret scanner.
// Scans full Git history (rejects shallow clones), tracked files, and optional web build output.
// Runs a self-test on every invocation using both shaped and unshaped synthetic secrets.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SECRET_NAME = '[\\w.-]*(?:secret|passw(?:or)?d|passphrase|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\\w.-]*';
const QUOTED_RE = new RegExp(`(${SECRET_NAME})["'\`]?\\s*(?::\\s*string\\s*)?[:=]\\s*(["'\`])([\\x21-\\x7e]{12,}?)\\2`, 'gi');
const BARE_RE = new RegExp(`(${SECRET_NAME})["'\`]?\\s*[:=]\\s*([A-Za-z0-9+/_=~-]{16,})(?![\\w.(\\[])`, 'gi');
const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9+/_=.~-]{20,})/g;
const DB_URL_CRED_RE = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^:\s"'`<>/@]+:([^@\s"'`<>)]+)@[^\s"'`<>)]+/gi;
const URL_PASSWORD_PLACEHOLDER_RE = /^(?:\.{2,}|…|\[REDACTED\]|<[^>]+>|\$\{[^}]+\}|pass(?:word)?|secret|xxx+|\*+)$/i;

const SHAPED_PATTERNS = [
  { id: 'pem_private_key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g },
  { id: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { id: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'openai_or_stripe_key', re: /\b(?:sk-[A-Za-z0-9]{20,}|sk_live_[A-Za-z0-9]{16,}|pk_live_[A-Za-z0-9]{16,})\b/g },
  { id: 'rock_ai_worker_token', re: /\brock_aw_[A-Za-z0-9_-]{20,}\b/g },
];

const LOCAL_URL_ALLOW = [
  /rock_local_only/i,
  /^postgres(?:ql)?:\/\/(?:[^@/]*@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i,
];

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / str.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksRandom(val) {
  if (!/\d/.test(val) || !/[A-Za-z]/.test(val)) return false;
  if (/\$\{|^https?:|^\w+:\/\/[^@]*$/.test(val)) return false;
  return shannonEntropy(val) >= 3.3;
}

function isIdentifierLike(val) {
  const parts = val.split(/[_.:/-]/);
  return parts.length > 1 && parts.every((w) => /^([a-z]+|[A-Z]+|[A-Z][a-z]+)?\d{0,4}$/.test(w));
}

function sha256(val) {
  return crypto.createHash('sha256').update(val).digest('hex');
}

export function maskLocalUrls(text) {
  return text.replace(/\b(?:postgres(?:ql)?|mysql|mongodb|redis):\/\/[^\s"'`<>)]+/gi, (url) => {
    const isLocal = /^(?:postgres(?:ql)?|mysql|mongodb|redis):\/\/(?:[^@/]*@)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?]|$)/i.test(url);
    if (isLocal && LOCAL_URL_ALLOW.some((re) => re.test(url))) {
      return url.replace(/\/\/[^@/]*@/, '//');
    }
    return url;
  });
}

export function scanTextForSecrets(text, place, allowHashes = new Set()) {
  const findings = [];
  const masked = maskLocalUrls(text);
  let commit = '';
  let file = '';
  const lines = masked.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (place === null) {
      if (/^commit [0-9a-f]{40}/.test(line)) commit = line.slice(7, 17);
      else if (/^(?:\+\+\+|---) [ab]\//.test(line)) file = line.slice(6);
      // Skip deleted/header metadata lines? Keep scanning both + and - so removed secrets are caught too.
    }
    if (line.length > 5_000_000) {
      findings.push({ location: place ?? file, kind: 'line_too_long', label: 'line', sha256: '' });
      continue;
    }
    const loc = place === null ? `history ${commit} ${file}` : `${place}:${i + 1}`;
    for (const pat of SHAPED_PATTERNS) {
      pat.re.lastIndex = 0;
      for (const m of line.matchAll(pat.re)) {
        const hash = sha256(m[0]);
        if (allowHashes.has(hash)) continue;
        findings.push({ location: loc, kind: pat.id, label: pat.id, sha256: hash });
      }
    }
    const candidates = [
      ...[...line.matchAll(QUOTED_RE)].map((m) => [m[1], m[3]]),
      ...[...line.matchAll(BARE_RE)].map((m) => [m[1], m[2]]),
      ...[...line.matchAll(BEARER_RE)].map((m) => [m[1], m[2]]),
    ];
    for (const [name, value] of candidates) {
      if (!looksRandom(value) || isIdentifierLike(value)) continue;
      const hash = sha256(value);
      if (allowHashes.has(hash)) continue;
      findings.push({ location: loc, kind: 'unshaped_secret', label: name.slice(-40), sha256: hash });
    }
    DB_URL_CRED_RE.lastIndex = 0;
    for (const m of line.matchAll(DB_URL_CRED_RE)) {
      const password = m[1];
      if (!password || URL_PASSWORD_PLACEHOLDER_RE.test(password)) continue;
      const hash = sha256(password);
      if (allowHashes.has(hash)) continue;
      findings.push({ location: loc, kind: 'db_url_credential', label: 'db_url_credential', sha256: hash });
    }
  }
  return findings;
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

function runSelfTest() {
  const shapedSample = `AKIA${'1234567890ABCDEF'}`;
  const unshapedSample = `const clientSecret = "r4nD0m_${'A9b8C7d6E5f4G3h2'}";`;
  const dbUrlSample = `ROCK_ADMIN_URL=postgres${'://'}admin:S3cr3tPass12345@db.prod.example.com:5432/rock`;
  const shapedHits = scanTextForSecrets(shapedSample, 'self-test');
  const unshapedHits = scanTextForSecrets(unshapedSample, 'self-test');
  const dbUrlHits = scanTextForSecrets(dbUrlSample, 'self-test');
  if (!shapedHits.some((h) => h.kind === 'aws_access_key')) {
    throw new Error('check-secrets self-test failed: shaped AWS key was not detected');
  }
  if (!unshapedHits.some((h) => h.kind === 'unshaped_secret')) {
    throw new Error('check-secrets self-test failed: unshaped random secret was not detected');
  }
  if (!dbUrlHits.some((h) => h.kind === 'db_url_credential')) {
    throw new Error('check-secrets self-test failed: non-local DB URL credential was not detected');
  }
}

function runCli() {
  runSelfTest();
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const requireBuild = process.argv.includes('--require-build');
  const allowPath = path.join(repoRoot, 'security', 'secrets-allowlist.json');
  const allowHashes = new Set();
  if (fs.existsSync(allowPath)) {
    const allowCfg = JSON.parse(fs.readFileSync(allowPath, 'utf8'));
    if (!Array.isArray(allowCfg?.allow)) {
      console.error('[check:secrets] FAIL: security/secrets-allowlist.json must have an allow array');
      process.exit(1);
    }
    for (let i = 0; i < allowCfg.allow.length; i += 1) {
      const entry = allowCfg.allow[i];
      if (!entry || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256) || typeof entry.reason !== 'string' || !entry.reason.trim()) {
        console.error(`[check:secrets] FAIL: security/secrets-allowlist.json allow[${i}] requires 64-hex sha256 and non-empty reason`);
        process.exit(1);
      }
      allowHashes.add(entry.sha256.toLowerCase());
    }
  }

  const problems = [];
  const shallowRes = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: repoRoot, encoding: 'utf8' });
  if (shallowRes.status !== 0) {
    console.error('[check:secrets] FAIL: git rev-parse failed (must run inside a Git repository)');
    process.exit(1);
  }
  if (shallowRes.stdout.trim() === 'true') {
    problems.push('Git history is shallow; fetch full history (fetch-depth: 0 in CI) before running secret scan');
  } else {
    const logRes = spawnSync('git', ['log', '--all', '-p', '--cc', '--no-color', '--no-ext-diff', '--no-textconv', '--text'], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (logRes.status !== 0) {
      console.error('[check:secrets] FAIL: git log failed:', logRes.stderr || logRes.error?.message || 'unknown error');
      process.exit(1);
    }
    for (const hit of scanTextForSecrets(logRes.stdout, null, allowHashes)) {
      problems.push(`${hit.location}: ${hit.label} (sha256 ${hit.sha256})`);
    }
  }

  const lsRes = spawnSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (lsRes.status !== 0) {
    console.error('[check:secrets] FAIL: git ls-files failed');
    process.exit(1);
  }
  const trackedFiles = lsRes.stdout.split('\n').filter(Boolean);
  for (const rel of trackedFiles) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const raw = fs.readFileSync(full);
    if (raw.includes(0)) continue;
    for (const hit of scanTextForSecrets(raw.toString('utf8'), rel, allowHashes)) {
      problems.push(`${hit.location}: ${hit.label} (sha256 ${hit.sha256})`);
    }
  }

  const distDir = path.join(repoRoot, 'apps', 'web', 'dist');
  let builtFiles = [];
  if (fs.existsSync(distDir)) {
    builtFiles = walkFiles(distDir);
    for (const full of builtFiles) {
      const raw = fs.readFileSync(full);
      if (raw.includes(0)) continue;
      const rel = path.relative(repoRoot, full);
      for (const hit of scanTextForSecrets(raw.toString('utf8'), rel, allowHashes)) {
        problems.push(`${hit.location}: ${hit.label} (sha256 ${hit.sha256})`);
      }
    }
  } else if (requireBuild) {
    problems.push('apps/web/dist does not exist; run pnpm build before check:secrets --require-build');
  }

  // Deduplicate identical location+sha256 lines.
  const uniqueProblems = [...new Set(problems)];
  console.log(`[check:secrets] scanned tracked=${trackedFiles.length} built=${builtFiles.length} allow=${allowHashes.size} findings=${uniqueProblems.length}`);
  if (uniqueProblems.length > 0) {
    for (const p of uniqueProblems) console.error(`[check:secrets] FAIL: ${p}`);
    process.exit(1);
  }
  console.log('[check:secrets] PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
