#!/usr/bin/env node
// F1 evaluation CLI. Without --candidate it runs the reference calibration baseline (not a model result).
// Usage: node apps/server/src/evaluation/f1-cli.ts [--candidate path/to/candidate-run.json]
import { readFileSync } from 'node:fs';
import { buildF1SyntheticDataset, buildReferenceBaseline, buildReferenceSearchRun, evaluateF1Run, evaluateF1Search, type F1CandidateRun } from './f1.ts';

function usage(): void {
  console.log('F1 evaluation (synthetic-only, no network/model calls)');
  console.log('  node apps/server/src/evaluation/f1-cli.ts                       # reference baseline calibration only');
  console.log('  node apps/server/src/evaluation/f1-cli.ts --candidate <file>    # evaluate a candidate-run JSON');
  console.log('Candidate JSON: { modelLabel, answers: [{ dealId, claims: [{ factId, text, citations }], metadata? }], retrieval?: { dealId: ref[] }, search_retrieval?: { queryId: ref[] } }');
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { usage(); return; }
  const dataset = buildF1SyntheticDataset();
  let candidate: F1CandidateRun = buildReferenceBaseline(dataset);
  let candidatePath: string | null = null;
  const idx = args.indexOf('--candidate');
  if (idx >= 0) {
    candidatePath = args[idx + 1] ?? null;
    if (!candidatePath) { console.error('--candidate にはJSONファイルを指定してください。'); process.exitCode = 2; return; }
    try {
      const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('トップレベルはJSONオブジェクトである必要があります');
      candidate = parsed as F1CandidateRun;
    } catch (e) { console.error('候補JSONを読み取れません: ' + (e as Error).message); process.exitCode = 2; return; }
  }
  const report = evaluateF1Run(dataset, candidate);
  const search = candidatePath ? (candidate.search_retrieval ? evaluateF1Search(dataset, candidate.search_retrieval) : null) : evaluateF1Search(dataset, buildReferenceSearchRun(dataset));
  const output = {
    dataset: { version: dataset.version, synthetic_only: dataset.syntheticOnly, cases: dataset.cases.length, expected_facts: dataset.cases.reduce((n, c) => n + c.expectedFacts.length, 0), injection_cases: dataset.cases.filter((c) => c.injection).length, search_queries: dataset.cases.reduce((n, c) => n + c.queries.length, 0) },
    candidate: { path: candidatePath, label: candidate.modelLabel ?? null, reference_baseline_only: candidatePath === null },
    f1: report,
    search,
    note: candidatePath === null ? 'Reference baseline is for evaluator calibration only; it is not a model evaluation result.' : 'Heuristic labeled-grounding evaluation; semantic support for arbitrary free-form claims still needs human/LLM judge calibration.',
  };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = report.gates.passed ? 0 : 1;
}

if (import.meta.main) main();
