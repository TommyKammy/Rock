import { buildGraph, compileTemplate } from '@draflow/core';
import { httpRequestNode, standardNodes } from '@draflow/nodes';
import { compensationSpec } from './compensation.js';
import { permitsCredentialDestination } from './http-auth.js';
import { scheduleFor } from './schedule.js';
// Recognize the installed implementation, not just its type string: hosts can replace a node.
const localTypes = new Set([
    'draflow.manualTrigger', 'draflow.webhook', 'draflow.schedule', 'draflow.childInput',
    'draflow.set', 'draflow.noOp', 'draflow.if', 'draflow.filter', 'draflow.splitOut',
    'draflow.switch', 'draflow.sort', 'draflow.limit', 'draflow.removeDuplicates',
    'draflow.aggregate', 'draflow.merge', 'draflow.wait', 'draflow.call', 'draflow.return',
]);
const localNodes = new Set(standardNodes.filter((node) => localTypes.has(node.type)));
const pages = standardNodes.find((node) => node.type === 'draflow.pages');
const dynamic = Symbol('expression');
function literal(value) {
    if (typeof value !== 'string' || !value.startsWith('='))
        return value;
    const template = compileTemplate(value);
    return template.hasExpressions ? dynamic : template.segments.map((segment) => segment.value).join('');
}
function httpEffect(node, installed, workflowId, check) {
    const page = installed.type === 'draflow.pages';
    function httpParameter(name, fallback) {
        const value = node.parameters[name];
        if (value !== undefined)
            return literal(value);
        const schemaDefault = installed.parameters.find((p) => p.name === name)?.default;
        return literal(schemaDefault === undefined ? fallback : schemaDefault);
    }
    const ref = node.credentials?.httpAuth;
    const auth = page ? undefined : httpParameter('authentication', 'none');
    const endpoint = page ? node.parameters.url : httpParameter('url', '');
    const url = typeof endpoint === 'string' ? URL.parse(endpoint) : null;
    const invalidBinding = page ? ref === '' :
        (auth !== dynamic && auth !== 'none' && auth !== 'credential') ||
            (auth === 'credential' && !ref) ||
            (ref !== undefined && (!ref || auth === 'none' || node.typeVersion !== 2));
    const invalidDestination = ref && endpoint !== dynamic && (!url || !permitsCredentialDestination(url));
    if (!check && (invalidBinding || invalidDestination))
        return { kind: 'blocked', credentialRefs: [] };
    const raw = page ? 'GET' : httpParameter('method', 'GET');
    const method = typeof raw === 'string' && /^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(raw) ? raw.toUpperCase() : null;
    const destination = url && ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : null;
    const credentialRefs = ref ? [ref] : [];
    if (invalidBinding || invalidDestination)
        return {
            kind: 'blocked', method, ...(destination && { destination }), credentialRefs,
            grantStatus: invalidBinding ? 'invalidBinding' : 'invalidDestination',
        };
    let grantStatus;
    if (check) {
        if (auth === dynamic)
            grantStatus = 'runtime';
        else if (!ref)
            grantStatus = 'anonymous';
        else if (!url)
            grantStatus = 'runtime';
        else
            grantStatus = check({ workflowId, nodeId: node.id, type: node.type, typeVersion: node.typeVersion,
                slot: 'httpAuth', id: ref }, url.origin);
    }
    return {
        kind: method === null ? 'unknown' : ['GET', 'HEAD'].includes(method) ? 'read' : 'write',
        method, destination, credentialRefs,
        ...(!page && !ref && { mayRedirect: true }),
        ...(grantStatus && { grantStatus }),
    };
}
function* impacts(node, installed, workflowId, check) {
    if (localNodes.has(installed))
        return;
    if (node.type === 'draflow.pages' && installed.wait === pages.wait) {
        yield httpEffect(node, installed, workflowId, check);
        if (installed.execute === pages.execute)
            return;
    }
    if (node.type === 'draflow.httpRequest' && installed.execute === httpRequestNode.execute && !installed.wait) {
        yield httpEffect(node, installed, workflowId, check);
        return;
    }
    const declared = installed.meta.externalEffect;
    if (declared !== 'none')
        yield {
            kind: declared === 'read' || declared === 'write' ? declared : 'undeclared',
            destination: null, credentialRefs: Object.values(node.credentials ?? {}),
        };
}
export function webhookPath(node) {
    const path = node.parameters.path;
    if (typeof path !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(path))
        throw Error('Invalid Webhook path');
    return '/webhook/' + path;
}
export function previewWorkflow(root, registry, load, sites, check) {
    const graphs = new Map();
    const children = new Map();
    let visits = 0;
    let effectBytes = 0;
    function countRecord(json) {
        effectBytes += Buffer.byteLength(json);
        if (effectBytes > 1024 * 1024)
            throw Error('Publication preview exceeds the output limit');
    }
    const triggers = root.nodes.filter((n) => !n.disabled && registry.require(n.type, n.typeVersion).meta.category === 'trigger');
    return {
        workflowId: root.id,
        workflowName: root.name,
        triggers: triggers.map((trigger) => {
            const effects = [];
            const calls = sites && new Map();
            if (calls)
                sites?.set(trigger.id, calls);
            const seen = new Set();
            function walk(flow, revision, start, phase) {
                const graph = graphs.get(flow) ?? buildGraph(flow);
                graphs.set(flow, graph);
                const pending = [start];
                while (pending.length) {
                    const id = pending.pop();
                    const key = JSON.stringify([flow.id, revision, id, phase]);
                    if (seen.has(key))
                        continue;
                    seen.add(key);
                    if (++visits > 50000)
                        throw Error('Publication preview exceeds the traversal limit');
                    const node = graph.nodes.get(id);
                    const installed = registry.require(node.type, node.typeVersion);
                    if (installed.version !== node.typeVersion)
                        throw Error('Pinned node version unavailable');
                    let blocked = false;
                    for (const entry of node.disabled ? [] : impacts(node, installed, flow.id, check)) {
                        blocked ||= entry.kind === 'blocked';
                        const effect = { workflowId: flow.id, revision, nodeId: id, nodeName: node.name, phase, ...entry };
                        countRecord(JSON.stringify(effect));
                        effects.push(effect);
                    }
                    for (const edge of graph.outgoing.get(id) ?? []) {
                        if (edge.from.port !== 'main' && edge.from.port !== 'error')
                            continue;
                        // Multi-input nodes can synchronize even on empty outputs.
                        const target = graph.nodes.get(edge.to.node);
                        const primary = edge.from.port === 'main' && edge.from.index === 0;
                        let canRoute = !node.disabled || primary;
                        if (blocked) {
                            const onError = node.settings?.onError;
                            canRoute = primary && (onError === 'continue' || node.settings?.alwaysOutputData === true) ||
                                edge.from.port === 'error' && edge.from.index === 0 && onError === 'errorOutput';
                        }
                        if (canRoute || registry.require(target.type, target.typeVersion).ports.inputs.length > 1)
                            pending.push(target.id);
                    }
                    if (node.disabled || blocked)
                        continue;
                    const undo = !installed.wait && installed.journalMode && compensationSpec(node);
                    if (undo)
                        child({
                            sourceWorkflow: flow.id, sourceRevision: revision, nodeId: id, kind: 'compensation',
                            workflowId: undo.workflowId, revision: undo.revision, order: undo.order,
                            onFailure: undo.onFailure === true, conditional: !!undo.when,
                        }, 'compensation', undo.when);
                    if (installed.wait && (node.type === 'draflow.call' || node.type === 'draflow.pages'))
                        child({
                            sourceWorkflow: flow.id, sourceRevision: revision, nodeId: id,
                            kind: node.type === 'draflow.pages' ? 'pages' : 'call',
                            workflowId: String(node.parameters.workflowId), revision: Number(node.parameters.revision),
                        }, phase);
                }
            }
            function child(site, phase, when) {
                if (calls) {
                    // Compare predicate changes privately. Never serialize the field or value into the report.
                    const identity = JSON.stringify([site, when?.field, when?.equals]);
                    countRecord(identity);
                    calls.set(identity, site);
                }
                const { workflowId: id, revision } = site;
                const key = JSON.stringify([id, revision]);
                const flow = children.get(key) ?? load(id, revision);
                children.set(key, flow);
                const entry = flow.nodes.find((n) => n.type === 'draflow.childInput' && !n.disabled);
                if (!entry)
                    throw Error('Missing child input');
                walk(flow, revision, entry.id, phase);
            }
            walk(root, null, trigger.id, 'execution');
            return {
                nodeId: trigger.id, nodeName: trigger.name, type: trigger.type,
                ...(trigger.type === 'draflow.webhook' && { path: webhookPath(trigger) }),
                ...(trigger.type === 'draflow.schedule' && { schedule: scheduleFor(trigger) }),
                effects,
            };
        }),
    };
}
function effectKey(e) {
    return JSON.stringify([e.workflowId, e.revision, e.nodeId, e.phase, e.kind, e.method,
        e.destination, e.mayRedirect, e.grantStatus, [...e.credentialRefs].sort()]);
}
function triggerCondition(trigger) {
    if (!trigger)
        return null;
    const { nodeId, nodeName, type, path, schedule } = trigger;
    return { nodeId, nodeName, type, path, schedule };
}
function difference(left, right) {
    return Array.from(left ?? []).filter(([key]) => !right?.has(key)).map(([, value]) => value);
}
export function compareWorkflows(active, proposed, registry, load, check) {
    const previousSites = new Map(), nextSites = new Map();
    const activePreview = active && previewWorkflow(active, registry, load, previousSites, check);
    const draft = previewWorkflow(proposed, registry, load, nextSites, check);
    const before = new Map(activePreview?.triggers.map((t) => [t.nodeId, t]));
    const after = new Map(draft.triggers.map((t) => [t.nodeId, t]));
    const changes = [];
    for (const id of new Set([...after.keys(), ...before.keys()])) {
        const previous = before.get(id), next = after.get(id);
        const previousEffects = new Map(previous?.effects.map((e) => [effectKey(e), e]));
        const nextEffects = new Map(next?.effects.map((e) => [effectKey(e), e]));
        const added = difference(nextEffects, previousEffects), removed = difference(previousEffects, nextEffects);
        const addedCalls = difference(nextSites.get(id), previousSites.get(id));
        const removedCalls = difference(previousSites.get(id), nextSites.get(id));
        const conditionChanged = !previous || !next || previous.type !== next.type || previous.path !== next.path ||
            JSON.stringify(previous.schedule) !== JSON.stringify(next.schedule);
        if (conditionChanged || added.length || removed.length || addedCalls.length || removedCalls.length)
            changes.push({ before: triggerCondition(previous), after: triggerCondition(next), conditionChanged, added, removed, addedCalls, removedCalls });
    }
    return changes;
}
//# sourceMappingURL=preview.js.map