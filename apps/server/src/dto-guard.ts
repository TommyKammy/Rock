import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export type DtoGuardRule = 'wildcard-select' | 'wildcard-returning' | 'raw-row-spread' | 'raw-row-return';

export interface DtoGuardViolation {
  file: string;
  line: number;
  rule: DtoGuardRule;
  snippet: string;
}

const WILDCARD_SELECT_RE = /\bselect\s+(?:[a-z_][a-z0-9_]*\.)?\*/i;
const WILDCARD_RETURNING_RE = /\breturning\s+(?:[a-z_][a-z0-9_]*\.)?\*/i;
const LOCKING_CLAUSE_RE = /\bfor\s+(?:update|share)\b/i;

interface LiteralChunk {
  text: string;
  startIndex: number;
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function snippetAt(lines: string[], line: number): string {
  return (lines[line - 1] ?? '').trim();
}

/**
 * Extracts string and template literals (replacing `${...}` with ` __EXPR__ ` for SQL inspection)
 * while skipping comments cleanly.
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
          i += 2;
          const exprStart = i;
          while (i < len && depth > 0) {
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            i += 1;
          }
          const inner = source.slice(exprStart, i - 1);
          chunks.push(...extractStringLiterals(inner).map((c) => ({ text: c.text, startIndex: exprStart + c.startIndex })));
          buf += ' __EXPR__ ';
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

/**
 * Strips comments and string/template literal contents (replacing non-newline chars with spaces)
 * so identifier/syntax scans ignore text inside strings and comments while keeping exact line numbers.
 */
function stripCommentsAndLiterals(source: string): string {
  const out = source.split('');
  let i = 0;
  const len = source.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < len; k += 1) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      blank(start, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      blank(start, i);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const cur = source[i];
        if (cur === '\\') {
          i += 2;
          continue;
        }
        if (quote === '`' && cur === '$' && source[i + 1] === '{') {
          blank(start, i);
          let depth = 1;
          i += 2;
          while (i < len && depth > 0) {
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            i += 1;
          }
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      blank(start, i);
      continue;
    }
    i += 1;
  }

  return out.join('');
}

const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isQueryResultExpr(expr: string, taintedRows: Set<string>, taintedArrays: Set<string>): boolean {
  const trimmed = expr.trim();
  if (/\b(?:await\s+)?(?:q|query)\s*\(/.test(trimmed) && /\.rows\s*\[/.test(trimmed)) return true;
  if (/\.\s*rows\s*\[/.test(trimmed)) return true;
  const aliasMatch = new RegExp(`^(?:await\\s+)?(${IDENT})(?:\\s+as\\s+[^,;)]+)?$`).exec(trimmed);
  if (aliasMatch && (taintedRows.has(aliasMatch[1]) || taintedArrays.has(aliasMatch[1]))) return true;
  const elemMatch = new RegExp(`^(${IDENT})\\s*\\[[^\\]]+\\]`).exec(trimmed);
  if (elemMatch && taintedArrays.has(elemMatch[1])) return true;
  return false;
}

function isQueryArrayExpr(expr: string, taintedArrays: Set<string>): boolean {
  const trimmed = expr.trim();
  if (/\.\s*rows\s*\.\s*map\s*\(/.test(trimmed)) return false;
  if (/\b(?:await\s+)?(?:q|query)\s*\(/.test(trimmed) && /\.rows\b(?!\s*\[)/.test(trimmed)) return true;
  if (/\.\s*rows\b(?!\s*\[)/.test(trimmed)) return true;
  const aliasMatch = new RegExp(`^(?:await\\s+)?(${IDENT})(?:\\s+as\\s+[^,;)]+)?$`).exec(trimmed);
  if (aliasMatch && taintedArrays.has(aliasMatch[1])) return true;
  return false;
}

function findSpreadVars(expr: string): string[] {
  const vars: string[] = [];
  const re = new RegExp(`\\.\\.\\.(${IDENT})\\b`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr)) !== null) vars.push(m[1]);
  return vars;
}

/**
 * Checks a single TypeScript source file for Issue #5 response DTO safety rules:
 * - `wildcard-select`: non-locking SQL `select *` / `select alias.*` in string/template literals.
 * - `wildcard-returning`: any SQL `returning *` / `returning alias.*`.
 * - `raw-row-spread`: spreading a query-derived row variable (any name) or destructured rest into a return / `c.json(...)`.
 * - `raw-row-return`: returning a raw `.rows` / `.rows[i]` query result directly from a handler or `c.json(...)`.
 */
export function findResponseDtoViolations(filePath: string, source: string): DtoGuardViolation[] {
  const lines = source.split('\n');
  const violations: DtoGuardViolation[] = [];
  const seen = new Set<string>();

  const pushViolation = (index: number, rule: DtoGuardRule) => {
    const line = lineNumberAt(source, index);
    const key = `${line}:${rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ file: filePath, line, rule, snippet: snippetAt(lines, line) });
  };

  // Pass 1: SQL literal checks (`wildcard-select` and `wildcard-returning`).
  for (const chunk of extractStringLiterals(source)) {
    let offset = 0;
    for (const part of chunk.text.split(';')) {
      const sel = WILDCARD_SELECT_RE.exec(part);
      if (sel && !LOCKING_CLAUSE_RE.test(part)) {
        pushViolation(chunk.startIndex + offset + sel.index, 'wildcard-select');
      }
      const ret = WILDCARD_RETURNING_RE.exec(part);
      if (ret) {
        pushViolation(chunk.startIndex + offset + ret.index, 'wildcard-returning');
      }
      offset += part.length + 1;
    }
  }

  // Pass 2: Scope-agnostic dataflow taint check for raw query rows, arbitrary variable spreads,
  // destructured-rest projections, and direct `.rows` / `.rows[i]` returns.
  const code = stripCommentsAndLiterals(source);
  const taintedRows = new Set<string>();
  const taintedArrays = new Set<string>();
  const spreadPayloads = new Set<string>();

  // Collect tainted query-result declarations (`const x = ...rows[0]`, `const list = ...rows`, `const { a, ...rest } = x`).
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})(?:\\s*:\\s*[^=]+)?\\s*=\\s*([^;\\n]+)`, 'g');
  const restDeclRe = new RegExp(`\\b(?:const|let|var)\\s+\\{[^}]*\\.\\.\\.(${IDENT})\\s*\\}\\s*=\\s*([^;\\n]+)`, 'g');
  const mapParamRe = new RegExp(`(${IDENT}|\\.rows)\\s*\\.\\s*map\\s*\\(\\s*(?:async\\s*)?\\(\\s*(${IDENT})\\b`, 'g');
  const mapRestRe = new RegExp(`\\.\\s*map\\s*\\(\\s*\\(\\s*\\{[^}]*\\.\\.\\.(${IDENT})\\s*\\}\\s*\\)\\s*=>\\s*(${IDENT})\\b`, 'g');
  const forOfRe = new RegExp(`\\bfor\\s*\\(\\s*(?:const|let)\\s+(${IDENT})\\s+of\\s+([^)]+)\\)`, 'g');

  // Fixpoint iterations handle aliases and chained spreads (`const q = r.rows[0]; const out = { ...q, x }; return c.json(out);`).
  for (let pass = 0; pass < 3; pass += 1) {
    let m: RegExpExecArray | null;

    declRe.lastIndex = 0;
    while ((m = declRe.exec(code)) !== null) {
      const name = m[1];
      const rhs = m[2];
      // Multi-line `.rows[0]` or `await q(...)` initializer: peek slightly ahead up to `;` if needed.
      let fullRhs = rhs;
      if (!code.slice(m.index, m.index + m[0].length + 1).endsWith(';') && rhs.trim().endsWith('(')) {
        const semi = code.indexOf(';', m.index);
        if (semi !== -1 && semi - m.index < 800) fullRhs = code.slice(m.index + m[0].length - rhs.length, semi);
      }

      if (isQueryArrayExpr(fullRhs, taintedArrays)) {
        taintedArrays.add(name);
      } else if (isQueryResultExpr(fullRhs, taintedRows, taintedArrays)) {
        taintedRows.add(name);
      }

      // Check `{ ...taintedVar, ... }` assigned to an intermediate payload variable.
      if (/\s*\{/.test(fullRhs)) {
        const spreads = findSpreadVars(fullRhs);
        if (spreads.some((sv) => taintedRows.has(sv) || spreadPayloads.has(sv))) {
          spreadPayloads.add(name);
        }
      }
      if (taintedRows.has(fullRhs.trim())) taintedRows.add(name);
      if (taintedArrays.has(fullRhs.trim())) taintedArrays.add(name);
      if (spreadPayloads.has(fullRhs.trim())) spreadPayloads.add(name);
    }

    restDeclRe.lastIndex = 0;
    while ((m = restDeclRe.exec(code)) !== null) {
      const restVar = m[1];
      const rhs = m[2];
      if (isQueryResultExpr(rhs, taintedRows, taintedArrays)) {
        spreadPayloads.add(restVar);
      }
    }

    mapParamRe.lastIndex = 0;
    while ((m = mapParamRe.exec(code)) !== null) {
      const arr = m[1];
      const param = m[2];
      if (arr === '.rows' || taintedArrays.has(arr)) {
        taintedRows.add(param);
      }
    }

    forOfRe.lastIndex = 0;
    while ((m = forOfRe.exec(code)) !== null) {
      const elem = m[1];
      const iterable = m[2];
      if (isQueryArrayExpr(iterable, taintedArrays)) taintedRows.add(elem);
    }
  }

  // Flag destructured rest inside `.map(({ tenant_id: _, ...u }) => u)`.
  let rm: RegExpExecArray | null;
  mapRestRe.lastIndex = 0;
  while ((rm = mapRestRe.exec(code)) !== null) {
    if (rm[1] === rm[2]) pushViolation(rm.index, 'raw-row-spread');
  }

  // Flag `return ...` expressions carrying tainted spreads, or returning raw rows from `returning *` / non-locking `select *`.
  // (`c.json(...)` checks tainted rows, arrays, and spreads at any property position below.)
  const returnRe = /\breturn\s+([^;\n]+)/g;
  while ((rm = returnRe.exec(code)) !== null) {
    const expr = rm[1].trim();
    if (/^\{\s*[^}]*\.\.\./.test(expr) || /\{[\s\S]*?\.\.\./.test(expr)) {
      const spreads = findSpreadVars(expr);
      if (spreads.some((sv) => taintedRows.has(sv) || spreadPayloads.has(sv))) {
        pushViolation(rm.index, 'raw-row-spread');
        continue;
      }
    }
    const ident = new RegExp(`^(${IDENT})\\s*$`).exec(expr);
    if (ident && spreadPayloads.has(ident[1])) {
      pushViolation(rm.index, 'raw-row-spread');
    }
  }

  const cJsonRe = /\bc\.json\s*\(([^;\n]+)\)/g;
  while ((rm = cJsonRe.exec(code)) !== null) {
    const arg = rm[1].trim().replace(/,\s*\d+\s*$/, '').trim();
    if (/\.\s*rows(?:\s*\[[^\]]+\])?$/.test(arg)) {
      pushViolation(rm.index, 'raw-row-return');
      continue;
    }
    if (arg.startsWith('{') && arg.includes('...')) {
      const spreads = findSpreadVars(arg);
      if (spreads.some((sv) => taintedRows.has(sv) || taintedArrays.has(sv) || spreadPayloads.has(sv))) {
        pushViolation(rm.index, 'raw-row-spread');
        continue;
      }
    }
    const ident = new RegExp(`^(${IDENT})$`).exec(arg);
    if (ident) {
      if (spreadPayloads.has(ident[1])) {
        pushViolation(rm.index, 'raw-row-spread');
      } else if (taintedRows.has(ident[1]) || taintedArrays.has(ident[1])) {
        pushViolation(rm.index, 'raw-row-return');
      }
    }
  }

  // Flag concise arrow returns `rows.map((item) => ({ ...item, extra: 1 }))`.
  if (taintedRows.size > 0 || spreadPayloads.size > 0) {
    const allBad = [...new Set([...taintedRows, ...spreadPayloads])].map(escapeRe).join('|');
    const arrowSpreadRe = new RegExp(`=>\\s*\\(\\s*\\{\\s*\\.\\.\\.(?:${allBad})\\b`, 'g');
    while ((rm = arrowSpreadRe.exec(code)) !== null) {
      pushViolation(rm.index, 'raw-row-spread');
    }
  }

  // Flag direct `return <var>` / `return <var>.rows[0]` / `c.json(<var>.rows[0])` when `<var>` comes from `returning *` or non-locking `select *`.
  const returningStarVarRe = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*=`, 'g');
  for (const chunk of extractStringLiterals(source)) {
    const isWildcardRet = WILDCARD_RETURNING_RE.test(chunk.text);
    const isWildcardSel = WILDCARD_SELECT_RE.test(chunk.text) && !LOCKING_CLAUSE_RE.test(chunk.text);
    if (isWildcardRet || isWildcardSel) {
      const before = code.slice(Math.max(0, chunk.startIndex - 240), chunk.startIndex);
      let dm: RegExpExecArray | null;
      let lastVar: string | null = null;
      returningStarVarRe.lastIndex = 0;
      while ((dm = returningStarVarRe.exec(before)) !== null) lastVar = dm[1];
      if (lastVar) {
        const retVarRe = new RegExp(`\\b(?:return|c\\.json\\()\\s*${escapeRe(lastVar)}(?:\\.rows(?:\\s*\\[[^\\]]+\\])?)?\\b`, 'g');
        const after = code.slice(chunk.startIndex, chunk.startIndex + 600);
        const hit = retVarRe.exec(after);
        if (hit) pushViolation(chunk.startIndex + hit.index, 'raw-row-return');
      } else if (/return\s*\(\s*await\s+/.test(before)) {
        const after = code.slice(chunk.startIndex, chunk.startIndex + 240);
        const inlineRet = /\)\s*\.\s*rows(?:\s*\[[^\]]+\])?/.exec(after);
        if (inlineRet) pushViolation(chunk.startIndex + inlineRet.index, 'raw-row-return');
      }
    }
  }

  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

/**
 * Scans the API server surface (`access.ts`, `app.ts`, `usecases.ts`, and `modules/*.ts`)
 * for non-locking wildcard selects, wildcard returnings, raw row spreads, and raw row returns.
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
