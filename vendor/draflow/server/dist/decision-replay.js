import { ExecutionEngine } from '@draflow/core';
import { decisionSteps, digest, httpDigest, offlineRegistry, sameEnvironment, } from './decision-audit.js';
const deny = async () => { throw new Error('No network during decision replay'); };
/** No NodeHost, scheduler, credential provider, real journal, approval or command ports.
 * Stop before using an answer to a different question, including a changed operation order. */
export async function compareDecision(options, receipt, original, candidate, comparedRevision, doc) {
    const missing = { status: 'unavailable', reason: 'incomplete' };
    if (!doc.result || receipt.outcome !== 'success')
        return missing;
    const differences = [];
    const reasonDifferences = new Set();
    function addReason(nodeId, runIndex) {
        const key = JSON.stringify([nodeId, runIndex]);
        if (reasonDifferences.has(key))
            return;
        reasonDifferences.add(key);
        differences.push({ nodeId, runIndex, field: 'reasons' });
    }
    function report() {
        return { status: differences.length ? 'different' : 'matched', revision: receipt.revision, comparedRevision, differences };
    }
    try {
        const rules = doc.rules.map(rule => rule.value);
        const installed = offlineRegistry(options, original, rules);
        if (!installed || !sameEnvironment(options, original, installed, doc))
            return { status: 'unavailable', reason: 'environment' };
        const registry = offlineRegistry(options, candidate, rules);
        if (!registry)
            return { status: 'unavailable', reason: 'unsupported' };
        let checkpoint;
        let resume;
        let waitIndex = 0;
        let httpIndex = 0;
        let ruleIndex = 0;
        let decisionIndex = 0;
        let incomplete = false;
        const expected = doc.result.steps;
        function checkOrder(state) {
            const { nodeId, runIndex } = state.stack[0];
            const step = expected[state.executions];
            if (step?.nodeId !== nodeId || step.runIndex !== runIndex) {
                differences.push({ nodeId, runIndex, field: 'order' });
                throw new Error('Different operation order');
            }
            return { nodeId, runIndex };
        }
        for (;;) {
            const engine = new ExecutionEngine({
                registry, limits: doc.limits, fetch: deny, credentialFetch: deny,
                clock: { now: () => doc.result.startedAt, sleep: async () => { } },
                persistence: {
                    ...(checkpoint && { checkpoint }), ...(resume && { resume }),
                    recordEvidence(nodeId, runIndex, kind, value) {
                        if (kind === 'decision') {
                            const fact = doc.decisions[decisionIndex++];
                            if (!fact || fact.nodeId !== nodeId || fact.runIndex !== runIndex || digest(fact.value) !== digest(value))
                                addReason(nodeId, runIndex);
                            return;
                        }
                        const rule = doc.rules[ruleIndex++];
                        if (!rule || rule.nodeId !== nodeId || rule.runIndex !== runIndex || digest(rule.value) !== digest(value))
                            incomplete = true;
                    },
                    suspend(state, request) {
                        const visit = checkOrder(state);
                        const fact = doc.waits[waitIndex++];
                        if (!fact?.response || fact.nodeId !== visit.nodeId || fact.runIndex !== visit.runIndex) {
                            incomplete = true;
                            return;
                        }
                        if (digest(request) !== digest(fact.request)) {
                            differences.push({ ...visit, field: 'arguments' });
                            return;
                        }
                        checkpoint = state;
                        resume = fact.response;
                    },
                    beginJournal(state) {
                        const visit = checkOrder(state);
                        const node = candidate.nodes.find(n => n.id === visit.nodeId);
                        return async (index, fingerprint, _send, scope) => {
                            const fact = doc.http[httpIndex++];
                            if (!fact || fact.nodeId !== visit.nodeId || fact.runIndex !== visit.runIndex || fact.index !== index) {
                                incomplete = true;
                                throw new Error('Missing response');
                            }
                            if (httpDigest(node, fingerprint, scope) !== fact.requestDigest) {
                                differences.push({ ...visit, field: 'arguments' });
                                throw new Error('Different request');
                            }
                            return fact.result;
                        };
                    },
                    endJournal: () => 'complete',
                },
            });
            const result = await engine.run(structuredClone(candidate), {
                runId: doc.runId, mode: receipt.mode, startNodeId: doc.triggerNodeId,
                triggerData: { main: [structuredClone(doc.items)] }, pinData: {},
            }).done;
            if (differences.length && (result.status !== 'success' || differences.some(d => d.field === 'arguments')))
                return report();
            if (incomplete)
                return missing;
            if (result.status === 'waiting') {
                if (!resume || !checkpoint || waitIndex > doc.waits.length)
                    return missing;
                continue;
            }
            if (result.status !== 'success')
                return missing;
            const actual = decisionSteps(result);
            for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
                const a = actual[i], b = expected[i];
                const { nodeId, runIndex } = (a ?? b);
                if (!a || !b || a.nodeId !== b.nodeId || a.runIndex !== b.runIndex) {
                    differences.push({ nodeId, runIndex, field: 'order' });
                    continue;
                }
                if (digest(a.reasons) !== digest(b.reasons))
                    addReason(nodeId, runIndex);
                for (const field of ['input', 'route', 'output', 'status'])
                    if (digest(a[field]) !== digest(b[field]))
                        differences.push({ nodeId, runIndex, field });
            }
            for (const omitted of doc.decisions.slice(decisionIndex))
                addReason(omitted.nodeId, omitted.runIndex);
            if (!differences.length && (waitIndex !== doc.waits.length || httpIndex !== doc.http.length || ruleIndex !== doc.rules.length))
                return missing;
            return report();
        }
    }
    catch {
        return missing;
    }
}
//# sourceMappingURL=decision-replay.js.map