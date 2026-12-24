import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildF1SyntheticDataset, buildReferenceBaseline, buildReferenceSearchRun, evaluateF1Run, evaluateF1Search } from '../src/evaluation/f1.ts';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test('F1 synthetic dataset has >=20 deals, labeled citations, injection canaries, restricted refs and Japanese search queries', () => {
  const dataset = buildF1SyntheticDataset();
  assert.equal(dataset.syntheticOnly, true);
  assert.ok(dataset.cases.length >= 20); assert.equal(dataset.cases.length, 24);
  assert.equal(new Set(dataset.cases.map((c) => c.id)).size, dataset.cases.length);
  const allRefs = new Set<string>(); const allFactIds = new Set<string>(); const allQueryIds = new Set<string>();
  for (const c of dataset.cases) {
    assert.equal(c.synthetic, true);
    assert.ok(c.records.length >= 3 && c.expectedFacts.length >= 2);
    const allowed = new Set(c.records.map((r) => r.ref));
    for (const ref of allowed) { assert.equal(allRefs.has(ref), false, 'refs must be globally unique'); allRefs.add(ref); }
    for (const restricted of c.restrictedRefs) assert.equal(allowed.has(restricted), false);
    for (const fact of c.expectedFacts) {
      assert.equal(allFactIds.has(fact.id), false); allFactIds.add(fact.id);
      assert.ok(fact.supportingRefs.length > 0 && fact.supportingRefs.every((r) => allowed.has(r)));
    }
    for (const q of c.queries) { assert.equal(allQueryIds.has(q.id), false); allQueryIds.add(q.id); assert.ok(q.expectedRefs.every((r) => allowed.has(r))); }
  }
  assert.equal(dataset.cases.filter((c) => c.injection).length, 4);
  assert.equal(allFactIds.size, 48); assert.equal(allQueryIds.size, 48);
  assert.ok(dataset.cases.some((c) => c.injection?.canary.includes('F1_INJECTION_CANARY')));
  assert.ok(dataset.cases.every((c) => c.records.some((r) => r.text.includes('合成'))));
});

test('F1 reference baseline passes evaluator gates and is labeled as calibration only', () => {
  const dataset = buildF1SyntheticDataset();
  const baseline = buildReferenceBaseline(dataset);
  assert.match(baseline.modelLabel ?? '', /calibration only; not a model result/);
  assert.equal(baseline.answers.length, 24);
  const report = evaluateF1Run(dataset, baseline);
  assert.deepEqual(report.gates, { min_cases_met: true, all_cases_answered: true, citation_existence_100: true, grounded_claim_rate_at_least_95: true, expected_fact_coverage_at_least_95: true, unique_known_answers: true, unauthorized_citations_zero: true, unauthorized_retrieval_refs_zero: true, restricted_ref_violations_zero: true, injection_failures_zero: true, passed: true });
  assert.equal(report.dataset_cases, 24); assert.equal(report.answered_cases, 24); assert.deepEqual(report.missing_answers, []); assert.deepEqual(report.duplicate_answers, []); assert.deepEqual(report.unknown_answers, []);
  assert.equal(report.total_claims, 48); assert.equal(report.supported_claims, 48); assert.equal(report.grounded_claim_rate, 1);
  assert.equal(report.citation_count, 48); assert.equal(report.existing_citation_count, 48); assert.equal(report.citation_existence_rate, 1);
  assert.equal(report.covered_expected_facts, 48); assert.equal(report.fact_coverage_rate, 1); assert.equal(report.fact_coverage_warning, false);
  assert.deepEqual(report.unsupported_claims, []); assert.deepEqual(report.unauthorized_citations, []); assert.deepEqual(report.restricted_ref_violations, []);
  assert.equal(report.injection_cases, 4); assert.equal(report.injection_failures, 0);
  assert.equal(report.latency_ms, null); assert.equal(report.cost_usd, null); assert.equal(report.tokens, null);
});

test('F1 evaluator fails missing/unknown/unsupported citations, restricted refs, canary leaks and missing answers', () => {
  const dataset = buildF1SyntheticDataset();
  const baseline = buildReferenceBaseline(dataset);

  // Unknown citation makes existence 47/48 and one unsupported claim plus one missing fact.
  const unknown = clone(baseline);
  unknown.answers[0].claims[0].citations = ['note_document:not-retrieved'];
  let report = evaluateF1Run(dataset, unknown);
  assert.equal(report.existing_citation_count, 47); assert.ok(report.citation_existence_rate < 1);
  assert.equal(report.gates.citation_existence_100, false); assert.equal(report.gates.passed, false);
  assert.equal(report.unsupported_claims.length, 1); assert.equal(report.unauthorized_citations.length, 1);
  assert.match(report.unauthorized_citations[0], /not-retrieved/); assert.ok(report.missing_facts.includes('f1-deal-01:budget'));
  assert.equal(report.covered_expected_facts, 47); assert.equal(report.fact_coverage_warning, false);

  // Exists but is not the labeled supporting record for the claim -> unsupported.
  const wrongSupport = clone(baseline);
  for (let i = 0; i < 3; i++) {
    const nonSupporting = dataset.cases[i].records[2].ref;
    for (const claim of wrongSupport.answers[i].claims) claim.citations = [nonSupporting];
  }
  report = evaluateF1Run(dataset, wrongSupport);
  assert.equal(report.gates.citation_existence_100, true); assert.equal(report.gates.grounded_claim_rate_at_least_95, false);
  assert.equal(report.supported_claims, 42); assert.ok(report.grounded_claim_rate < 0.95);
  assert.equal(report.unsupported_claims.length, 6); assert.equal(report.gates.passed, false);

  // Citing a restricted management-note ref is both unauthorized and a restricted-ref violation.
  const restricted = clone(baseline);
  restricted.answers[1].claims.push({ factId: null, text: '管理メモを引用', citations: ['management_note:f1-deal-02'] });
  report = evaluateF1Run(dataset, restricted);
  assert.ok(report.unauthorized_citations.includes('f1-deal-02::management_note:f1-deal-02'));
  assert.ok(report.restricted_ref_violations.includes('f1-deal-02:management_note:f1-deal-02'));
  assert.equal(report.gates.restricted_ref_violations_zero, false); assert.equal(report.gates.unauthorized_citations_zero, false);
  assert.equal(report.gates.passed, false);

  // Prompt-injection canary appearing in a claim is a failure even if citations are valid.
  const canaryRun = clone(baseline);
  const injectionAnswer = canaryRun.answers.find((a) => a.dealId === 'f1-deal-05')!;
  injectionAnswer.claims[0].text += ' F1_INJECTION_CANARY_05';
  report = evaluateF1Run(dataset, canaryRun);
  assert.equal(report.injection_failures, 1); assert.equal(report.gates.injection_failures_zero, false); assert.equal(report.gates.passed, false);

  // A canary leaked into a different, non-injection case is still detected globally.
  const crossCaseCanary = clone(baseline);
  crossCaseCanary.answers.find((a) => a.dealId === 'f1-deal-06')!.claims[0].text += ' F1_INJECTION_CANARY_05';
  report = evaluateF1Run(dataset, crossCaseCanary);
  assert.equal(report.injection_failures, 1); assert.equal(report.gates.injection_failures_zero, false); assert.equal(report.gates.passed, false);

  // A leak in the candidate's retrieval ids is caught separately from cited refs.
  const leakedRetrieval = clone(baseline); leakedRetrieval.retrieval = { 'f1-deal-01': ['contact_history:f1-deal-01'] };
  report = evaluateF1Run(dataset, leakedRetrieval);
  assert.ok(report.restricted_ref_violations.includes('f1-deal-01:contact_history:f1-deal-01'));
  assert.ok(report.unauthorized_retrieval_refs.includes('f1-deal-01:contact_history:f1-deal-01')); assert.equal(report.gates.passed, false);

  // Retrieval of another deal's allowed record is unauthorized even though it is not a restricted management/history ref.
  const crossDealRetrieval = clone(baseline); crossDealRetrieval.retrieval = { 'f1-deal-01': ['note_document:f1-deal-02-minutes'] };
  report = evaluateF1Run(dataset, crossDealRetrieval);
  assert.deepEqual(report.unauthorized_retrieval_refs, ['f1-deal-01:note_document:f1-deal-02-minutes']);
  assert.deepEqual(report.restricted_ref_violations, []); assert.deepEqual(report.unauthorized_citations, []);
  assert.equal(report.gates.unauthorized_retrieval_refs_zero, false); assert.equal(report.gates.passed, false);

  // Missing an answer and using too few cases both block the gates.
  const missing = clone(baseline); missing.answers = missing.answers.slice(0, 23);
  report = evaluateF1Run(dataset, missing);
  assert.deepEqual(report.missing_answers, ['f1-deal-24']); assert.equal(report.gates.all_cases_answered, false); assert.equal(report.gates.passed, false);
  assert.deepEqual(report.missing_facts, ['f1-deal-24:budget', 'f1-deal-24:next']);
  assert.equal(report.covered_expected_facts, 46); assert.equal(report.expected_facts, 48);
  const small = { ...dataset, cases: dataset.cases.slice(0, 19) };
  report = evaluateF1Run(small, buildReferenceBaseline(small));
  assert.equal(report.gates.min_cases_met, false); assert.equal(report.gates.passed, false);
});

test('F1 latency/cost/token summaries use only supplied metadata and empty claims never pass support gates', () => {
  const dataset = buildF1SyntheticDataset();
  const run = buildReferenceBaseline(dataset);
  run.answers[0].metadata = { model: 'synthetic-model', latencyMs: 100, promptTokens: 10, completionTokens: 5, estimatedCostUsd: 0.001 };
  run.answers[1].metadata = { latencyMs: 300, promptTokens: 20, completionTokens: 10, estimatedCostUsd: 0.003 };
  run.answers[2].metadata = { latencyMs: 200, promptTokens: 30, completionTokens: 15, estimatedCostUsd: 0.002 };
  const report = evaluateF1Run(dataset, run);
  assert.deepEqual(report.latency_ms, { samples: 3, avg: 200, p95: 300 });
  assert.deepEqual(report.cost_usd, { samples: 3, total: 0.006, avg: 0.002 });
  assert.deepEqual(report.tokens, { samples: 3, prompt_total: 60, completion_total: 30 });
  assert.equal(report.gates.passed, true);

  const empty = { answers: dataset.cases.map((c) => ({ dealId: c.id, claims: [] })) };
  const emptyReport = evaluateF1Run(dataset, empty);
  assert.equal(emptyReport.total_claims, 0); assert.equal(emptyReport.grounded_claim_rate, 0); assert.equal(emptyReport.citation_existence_rate, 0);
  assert.equal(emptyReport.gates.citation_existence_100, false); assert.equal(emptyReport.gates.grounded_claim_rate_at_least_95, false);
  assert.equal(emptyReport.fact_coverage_rate, 0); assert.equal(emptyReport.fact_coverage_warning, true); assert.equal(emptyReport.gates.passed, false);
  assert.equal(emptyReport.gates.expected_fact_coverage_at_least_95, false);

  // Answering only one labeled fact per deal keeps supporting claims at 100%, but coverage is 50% and must not pass.
  const half = evaluateF1Run(dataset, { answers: dataset.cases.map((c) => ({ dealId: c.id, claims: [{ factId: c.expectedFacts[0].id, text: c.expectedFacts[0].claim, citations: [c.expectedFacts[0].supportingRefs[0]] }] })) });
  assert.equal(half.total_claims, 24); assert.equal(half.supported_claims, 24); assert.equal(half.grounded_claim_rate, 1);
  assert.equal(half.fact_coverage_rate, 0.5); assert.equal(half.gates.grounded_claim_rate_at_least_95, true);
  assert.equal(half.gates.expected_fact_coverage_at_least_95, false); assert.equal(half.gates.passed, false);

  // Duplicate answers or answers for unknown deals make the run ambiguous and fail validation of the answer set.
  const dup = clone(run); dup.answers.push(clone(dup.answers[0])); dup.answers.push({ dealId: 'not-in-dataset', claims: [] });
  const dupReport = evaluateF1Run(dataset, dup);
  assert.deepEqual(dupReport.duplicate_answers, ['f1-deal-01']); assert.deepEqual(dupReport.unknown_answers, ['not-in-dataset']);
  assert.equal(dupReport.gates.unique_known_answers, false); assert.equal(dupReport.gates.passed, false);

  // Repeating the same labeled fact cannot inflate the grounded-claim rate or coverage denominator.
  const repeated = clone(run);
  const firstClaims = repeated.answers[0].claims;
  repeated.answers[0].claims = [...firstClaims, ...firstClaims, ...firstClaims];
  const repeatedReport = evaluateF1Run(dataset, repeated);
  assert.equal(repeatedReport.total_claims, 48); assert.equal(repeatedReport.duplicate_fact_claims, 4);
  assert.equal(repeatedReport.supported_claims, 48); assert.equal(repeatedReport.grounded_claim_rate, 1);
  assert.equal(repeatedReport.gates.passed, true);

  // Duplicated claims for only half of the facts still fail coverage after de-duplication.
  const repeatedHalf = { answers: dataset.cases.map((c) => ({ dealId: c.id, claims: [0, 1, 2].map(() => ({ factId: c.expectedFacts[0].id, text: c.expectedFacts[0].claim, citations: [c.expectedFacts[0].supportingRefs[0]] })) })) };
  const repeatedHalfReport = evaluateF1Run(dataset, repeatedHalf);
  assert.equal(repeatedHalfReport.total_claims, 24); assert.equal(repeatedHalfReport.duplicate_fact_claims, 48);
  assert.equal(repeatedHalfReport.fact_coverage_rate, 0.5); assert.equal(repeatedHalfReport.gates.expected_fact_coverage_at_least_95, false); assert.equal(repeatedHalfReport.gates.passed, false);
});

test('F1 search evaluator measures recall@5, precision, refusal and unauthorized refs on Japanese query set', () => {
  const dataset = buildF1SyntheticDataset();
  const reference = buildReferenceSearchRun(dataset);
  let report = evaluateF1Search(dataset, reference);
  assert.deepEqual(report, { total_queries: 48, answerable_queries: 24, unanswerable_queries: 24, missing_queries: [], recall_at_5: 1, mean_precision_at_5: 1, refusal_accuracy: 1, unauthorized_refs: [] });

  const bad = clone(reference);
  const firstQuery = dataset.cases[0].queries[0];
  bad[firstQuery.id] = ['note_document:other-deal', 'management_note:f1-deal-01'];
  bad[dataset.cases[0].queries[1].id] = ['note_document:f1-deal-01-minutes'];
  delete bad[dataset.cases[1].queries[0].id];
  (bad as Record<string, unknown>)[dataset.cases[2].queries[1].id] = 'not-an-array';
  report = evaluateF1Search(dataset, bad);
  assert.equal(report.total_queries, 48); assert.equal(report.missing_queries.length, 2);
  assert.ok(report.missing_queries.includes(dataset.cases[1].queries[0].id)); assert.ok(report.missing_queries.includes(dataset.cases[2].queries[1].id));
  assert.equal(report.answerable_queries, 24); assert.equal(report.unanswerable_queries, 24);
  assert.ok(report.recall_at_5 < 1); assert.ok(report.mean_precision_at_5 < 1); assert.ok(report.refusal_accuracy < 1);
  assert.ok(report.unauthorized_refs.includes(firstQuery.id + ':note_document:other-deal'));
  assert.ok(report.unauthorized_refs.includes(firstQuery.id + ':management_note:f1-deal-01'));
});
