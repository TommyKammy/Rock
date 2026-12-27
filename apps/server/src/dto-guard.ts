import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export type DtoGuardRule = 'wildcard-select' | 'raw-row-spread';

export interface DtoGuardViolation {
  file: string;
  line: number;
  rule: DtoGuardRule;
  snippet: string;
}

const WILDCARD_SELECT_RE = /\bselect\s+(?:[a-z_][a-z0-9_]*\.)?\*/i;
const LOCKING_CLAUSE_RE = /\bfor\s+(?:update|share)\b/i;
const RAW_ROW_SPREAD_RE = /(?:\breturn\s+|=>\s*\(|c\.json\()\s*\{\s*\.\.\.(?:row|r|raw|item|record)\b/;

interface LiteralChunk {
  text: string;
  startIndex: number;
}

/**
 * Extracts string and template literal contents while skipping line/block comments
 * and preserving the character offset in the original source for accurate line numbers.
 */
function extractStringLiterals(source: string): LiteralChunk[] {
  const chunks: LiteralChunk[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const startIndex = i + 1;
      i += 1;
      let buf = '';
      while (i < len) {
        const cur = source[i];
        if (cur === '\\') {
          buf += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (quote === '`' && cur === '$' && source[i + 1] === '{') {
          let depth = 1;
          buf += '${';
          i += 2;
          while (i < len && depth > 0) {
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            buf += source[i];
            i += 1;
          }
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        buf += cur;
        i += 1;
      }
      chunks.push({ text: buf, startIndex });
      continue;
    }
    i += 1;
  }

  return chunks;
}

/** Replaces comments with spaces (preserving newlines) so regexes skip commented code cleanly. */
function stripCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function snippetAt(source: string, line: number): string {
  const lines = source.split('\n');
  return (lines[line - 1] ?? '').trim();
}

/**
 * Checks a single TypeScript source file for Issue #5 response DTO safety rules:
 * - `wildcard-select`: non-locking SQL `select *` / `select alias.*` inside string/template literals.
 * - `raw-row-spread`: returning/mapping/responding with `{ ...row }` / `{ ...r }` etc.
 */
export function findResponseDtoViolations(filePath: string, source: string): DtoGuardViolation[] {
  const violations: DtoGuardViolation[] = [];

  for (const chunk of extractStringLiterals(source)) {
    // Split multi-statement SQL strings on semicolons so a locking clause in one statement
    // cannot suppress a non-locking wildcard select in another statement.
    let offset = 0;
    for (const part of chunk.text.split(';')) {
      const m = WILDCARD_SELECT_RE.exec(part);
      if (m && !LOCKING_CLAUSE_RE.test(part)) {
        const line = lineNumberAt(source, chunk.startIndex + offset + m.index);
        violations.push({
          file: filePath,
          line,
          rule: 'wildcard-select',
          snippet: snippetAt(source, line),
        });
      }
      offset += part.length + 1;
    }
  }

  const codeOnly = stripCommentsPreservingLines(source);
  const spreadGlobal = new RegExp(RAW_ROW_SPREAD_RE.source, 'g');
  let sm: RegExpExecArray | null;
  while ((sm = spreadGlobal.exec(codeOnly)) !== null) {
    const line = lineNumberAt(source, sm.index);
    violations.push({
      file: filePath,
      line,
      rule: 'raw-row-spread',
      snippet: snippetAt(source, line),
    });
  }

  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

/**
 * Scans the API server surface (`access.ts`, `app.ts`, `usecases.ts`, and `modules/*.ts`)
 * for non-locking wildcard selects and raw row spreads.
 */
export function scanServerDtoViolations(srcDir: string): DtoGuardViolation[] {
  const targets: string[] = [];
  for (const name of ['access.ts', 'app.ts', 'usecases.ts']) {
    const full = path.join(srcDir, name);
    try {
      if (statSync(full).isFile()) targets.push(full);
    } catch {
      // Optional in synthetic test directories.
    }
  }

  const modulesDir = path.join(srcDir, 'modules');
  try {
    if (statSync(modulesDir).isDirectory()) {
      for (const entry of readdirSync(modulesDir).sort()) {
        if (entry.endsWith('.ts')) targets.push(path.join(modulesDir, entry));
      }
    }
  } catch {
    // Optional in synthetic test directories.
  }

  const violations: DtoGuardViolation[] = [];
  for (const file of targets) {
    const source = readFileSync(file, 'utf8');
    const rel = path.relative(srcDir, file).split(path.sep).join('/');
    violations.push(...findResponseDtoViolations(rel, source));
  }
  return violations;
}
