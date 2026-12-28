#!/usr/bin/env node
// Composable Core Standard v1.0 architecture static checks:
// C-01b (no foreign DB drivers/URLs/remote flags),
// C-02a (all mounted routes/entries listed in docs/profile.md),
// C-02b (no DB/server imports in web, no direct write SQL in main/app, no eval/Function, no unauthorized psql),
// C-07a (no outbound network calls inside db.write/db.read callbacks).
// Runs violation-sample self-tests on every invocation.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DISALLOWED_DB_DRIVERS = [
  'mysql', 'mysql2', 'mongodb', 'mssql', 'oracledb', 'redis', 'ioredis',
  '@libsql/client', '@neondatabase/serverless', '@planetscale/database',
];

const ALLOWED_PSQL_FILES = new Set([
  'scripts/backup.sh',
  'scripts/restore.sh',
  'scripts/db.sh',
]);

const WRITE_SQL_RE = /\b(?:insert\s+into|replace\s+into|merge\s+into|delete\s+from|truncate\s+table|update\s+rock\.\w+\s+set)\b/i;
const OUTBOUND_CALL_RE = /\b(?:fetch|safeRequest|sendMail|postMessage|generateText|streamText)\s*\(|\bstorage\.(?:put|get|del)\s*\(/;
const DB_URL_RE = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|libsql|sqlserver):\/\/[^\s"'`<>)]+/gi;
const LOCAL_OR_PLACEHOLDER_DB_URL_RE = /^(?:postgres(?:ql)?:\/\/(?:[^@/]*@)?(?:127\.0\.0\.1|localhost|\[::1\]|<[^>]+>|host|host\.docker\.internal)(?::\d+)?(?:\/|$))/i;

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (entry.isFile() && (!exts || exts.some((e) => entry.name.endsWith(e)))) out.push(full);
  }
  return out;
}

/** Strips JS/TS comments and replaces string/template literals with spaces while preserving line structure. */
function stripCommentsAndStrings(src, keepStrings = false) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += keepStrings ? q : ' ';
      i += 1;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) {
          out += keepStrings ? src.slice(i, i + 2) : '  ';
          i += 2;
          continue;
        }
        out += keepStrings ? src[i] : (src[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < n) { out += keepStrings ? q : ' '; i += 1; }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Finds outbound network/storage/AI calls directly inside db.write(...) / db.read(...) callbacks. */
export function findTxOutboundViolations(src, fileLabel = 'source.ts') {
  const code = stripCommentsAndStrings(src, false);
  const violations = [];
  const callRe = /\bdb\.(?:write|read)\s*\(/g;
  for (const m of code.matchAll(callRe)) {
    const startIdx = m.index + m[0].length - 1;
    let depth = 0;
    let endIdx = -1;
    for (let i = startIdx; i < code.length; i += 1) {
      if (code[i] === '(') depth += 1;
      else if (code[i] === ')') {
        depth -= 1;
        if (depth === 0) { endIdx = i; break; }
      }
    }
    if (endIdx === -1) continue;
    const body = code.slice(startIdx, endIdx + 1);
    const hit = OUTBOUND_CALL_RE.exec(body);
    if (hit) {
      const line = code.slice(0, startIdx + hit.index).split('\n').length;
      violations.push(`C-07a ${fileLabel}:${line}: outbound call "${hit[0].trim()}" inside db.write/db.read`);
    }
  }
  return violations;
}

export function findDirectDbDriverViolations(pkgJson, fileLabel = 'package.json') {
  const violations = [];
  const allDeps = {
    ...(pkgJson.dependencies ?? {}),
    ...(pkgJson.devDependencies ?? {}),
    ...(pkgJson.optionalDependencies ?? {}),
  };
  for (const name of Object.keys(allDeps)) {
    if (DISALLOWED_DB_DRIVERS.includes(name)) {
      violations.push(`C-01b ${fileLabel}: disallowed DB driver dependency "${name}"`);
    }
  }
  return violations;
}

export function findCodeExecOrBoundaryViolations(src, relPath) {
  const violations = [];
  const codeOnly = stripCommentsAndStrings(src, false);
  if (relPath.startsWith('apps/web/src/')) {
    if (/\bfrom\s+['"](?:@rock\/db|\.\.\/(?:\.\.\/)*server|\.\.\/(?:\.\.\/)*packages\/db)/.test(src)) {
      violations.push(`C-02b ${relPath}: web client imports server or DB package`);
    }
  }
  if (relPath === 'apps/server/src/main.ts' || relPath === 'apps/server/src/app.ts') {
    if (WRITE_SQL_RE.test(src)) {
      violations.push(`C-02b ${relPath}: direct write SQL inside entrypoint/router file`);
    }
  }
  if (relPath.startsWith('apps/server/src/')) {
    if (/\beval\s*\(|\bnew\s+Function\b|\bReflect\.apply\s*\(/.test(codeOnly)) {
      violations.push(`C-02b ${relPath}: forbidden dynamic code execution (eval / new Function / Reflect.apply)`);
    }
  }
  return violations;
}

export function extractMountedEntries(appSrc) {
  const entries = new Set(['/api/healthz', '/api/ops/monitor', '/api/v1', '/api/mcp', '/api/scim/v2', '/api/auth', 'pg-boss']);
  for (const m of appSrc.matchAll(/\b(mount[A-Z]\w*)\s*\(\s*app\s*,\s*db\s*\)/g)) {
    entries.add(m[1]);
  }
  return [...entries].sort();
}

export function findMissingProfileEntries(entries, profileMarkdown) {
  const cells = [];
  let head = null;
  for (const line of profileMarkdown.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) { head = null; continue; }
    const row = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (head === null) {
      head = row[0].replace(/[*`]/g, '');
    } else if (/^入口/.test(head)) {
      cells.push(...row);
    }
  }
  if (cells.length === 0) {
    return ['C-02a docs/profile.md: missing Markdown table whose first column header starts with "入口"'];
  }
  const haystack = cells.join('\n');
  const violations = [];
  for (const name of entries) {
    if (!haystack.includes(name)) {
      violations.push(`C-02a docs/profile.md: entry "${name}" is missing from the 入口 table`);
    }
  }
  return violations;
}

function runSelfTest() {
  if (findDirectDbDriverViolations({ dependencies: { mysql2: '^3.0.0' } }).length === 0) {
    throw new Error('check-arch self-test failed: mysql2 must be rejected');
  }
  if (findCodeExecOrBoundaryViolations("eval('1+1')", 'apps/server/src/bad.ts').length === 0) {
    throw new Error('check-arch self-test failed: eval() must be rejected');
  }
  if (findCodeExecOrBoundaryViolations("import { x } from '@rock/db';", 'apps/web/src/bad.ts').length === 0) {
    throw new Error('check-arch self-test failed: web importing @rock/db must be rejected');
  }
  if (findTxOutboundViolations("await db.write(async (q) => { await fetch('https://example.test'); });", 'bad.ts').length === 0) {
    throw new Error('check-arch self-test failed: fetch inside db.write must be rejected');
  }
  if (findMissingProfileEntries(['mountDemo'], '| 入口 | 認証 |\n|---|---|\n| /api/healthz | none |').length === 0) {
    throw new Error('check-arch self-test failed: missing entry in profile table must be rejected');
  }
}

function runCli() {
  runSelfTest();
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const problems = [];

  // 1. C-01b: check all package.json manifests for disallowed DB drivers.
  const pkgFiles = [
    path.join(repoRoot, 'package.json'),
    ...walkFiles(path.join(repoRoot, 'apps'), ['package.json']),
    ...walkFiles(path.join(repoRoot, 'packages'), ['package.json']),
  ].filter((f) => fs.existsSync(f));
  for (const pf of pkgFiles) {
    const rel = path.relative(repoRoot, pf).split(path.sep).join('/');
    const pkg = JSON.parse(fs.readFileSync(pf, 'utf8'));
    problems.push(...findDirectDbDriverViolations(pkg, rel));
  }

  // 2. C-01b & C-02b: scan server/web/scripts sources.
  const srcFiles = [
    ...walkFiles(path.join(repoRoot, 'apps', 'server', 'src'), ['.ts', '.js', '.mjs']),
    ...walkFiles(path.join(repoRoot, 'apps', 'web', 'src'), ['.ts', '.tsx', '.js', '.jsx']),
    ...walkFiles(path.join(repoRoot, 'scripts'), ['.sh', '.mjs', '.js']),
  ];
  for (const sf of srcFiles) {
    const rel = path.relative(repoRoot, sf).split(path.sep).join('/');
    const content = fs.readFileSync(sf, 'utf8');
    problems.push(...findCodeExecOrBoundaryViolations(content, rel));

    if (rel.startsWith('apps/server/src/')) {
      problems.push(...findTxOutboundViolations(content, rel));
    }

    if (rel.endsWith('.sh') || rel.endsWith('.ts') || rel.endsWith('.mjs')) {
      for (const m of content.matchAll(DB_URL_RE)) {
        const url = m[0];
        if (!LOCAL_OR_PLACEHOLDER_DB_URL_RE.test(url)) {
          problems.push(`C-01b ${rel}: non-local/non-placeholder DB URL found`);
        }
      }
      if (/\bpsql\s/.test(content) && !ALLOWED_PSQL_FILES.has(rel)) {
        if (!rel.startsWith('scripts/check-architecture')) {
          problems.push(`C-02b ${rel}: unauthorized psql invocation`);
        }
      }
      if (/\bremote\s*:\s*true\b|--remote\b/.test(stripCommentsAndStrings(content, false)) && !rel.startsWith('scripts/check-architecture')) {
        problems.push(`C-01b ${rel}: disallowed remote binding/flag`);
      }
    }
  }

  // 3. C-02a: verify mounted entries in app.ts exist in docs/profile.md 入口 table.
  const appPath = path.join(repoRoot, 'apps', 'server', 'src', 'app.ts');
  const profilePath = path.join(repoRoot, 'docs', 'profile.md');
  const entries = extractMountedEntries(fs.readFileSync(appPath, 'utf8'));
  if (!fs.existsSync(profilePath)) {
    problems.push('C-02a docs/profile.md: file is missing');
  } else {
    problems.push(...findMissingProfileEntries(entries, fs.readFileSync(profilePath, 'utf8')));
  }

  console.log(`[check:arch] scanned files=${srcFiles.length} packages=${pkgFiles.length} entries=${entries.length} findings=${problems.length}`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`[check:arch] FAIL: ${p}`);
    process.exit(1);
  }
  console.log('[check:arch] PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
