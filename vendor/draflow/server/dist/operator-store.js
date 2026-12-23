import { createHash, randomUUID } from 'node:crypto';
import { parseWorkflow } from '@draflow/core';
export const roles = ['viewer', 'operator', 'publisher', 'admin', 'disabled'];
export const grants = ['reconcile', 'compensate', 'credentials'];
export class OperatorError extends Error {
    status;
    constructor(status) {
        super(String(status));
        this.status = status;
    }
}
const deny = (s) => {
    throw new OperatorError(s);
};
export function validPolicy(p) {
    if (!p || typeof p !== 'object' || !('role' in p) || !roles.includes(p.role))
        return false;
    return (!('grants' in p) ||
        (Array.isArray(p.grants) &&
            p.grants.every((g) => grants.includes(g)) &&
            (p.grants.length === 0 || p.role === 'operator' || p.role === 'admin')));
}
const permissions = {
    disabled: [],
    viewer: ['read'],
    operator: ['read', 'resume', 'cancel', 'redrive', 'start'],
    publisher: ['read', 'publish', 'activate', 'release', 'releaseWithHttpGrants'],
    admin: ['read', 'resume', 'cancel', 'redrive', 'start', 'publish', 'activate', 'release', 'releaseWithHttpGrants', 'membership', ...grants],
};
const reasons = [
    'receiver-confirmed',
    'receiver-absent',
    'incident-recovery',
    'release',
    'access-change',
    'operator-request',
];
const digest = (s) => createHash('sha256').update(s).digest('hex');
function field(v, max = 256) {
    if (typeof v !== 'string' || !v.length || v.length > max || /[\x00-\x1f]/.test(v))
        return deny(400);
    return v;
}
const statusExpr = `CASE WHEN c.state='manual' THEN 'manual' WHEN c.state='compensating' THEN 'compensating'
 WHEN r.state='waiting' AND EXISTS(SELECT 1 FROM pageRuns p WHERE p.runId=r.runId AND p.retryAt IS NOT NULL) THEN 'throttled' ELSE r.state END`;
const runFields = 'r.runId,r.workflowId,r.revision,r.acceptedAt,r.startedAt,r.stoppedAt,r.state,r.outcome';
export class OperatorStore {
    sql;
    atomic;
    now;
    shared;
    constructor(sql, atomic, now, shared) {
        this.sql = sql;
        this.atomic = atomic;
        this.now = now;
        this.shared = shared;
    }
    credentialAccess(id) {
        return this.sql('SELECT enabled,version FROM credential_access WHERE credential=?').get(id);
    }
    heartbeat(worker) {
        this.sql('INSERT INTO worker_health VALUES(?,?) ON CONFLICT(worker) DO UPDATE SET stamp=excluded.stamp').run(worker, this.now());
    }
    list(q) {
        const where = [], args = [];
        for (const [key, column] of [
            ['workflow', 'r.workflowId'],
            ['id', 'r.runId'],
            ['revision', 'r.revision'],
            ['status', statusExpr],
        ]) {
            if (q[key] !== undefined) {
                where.push(column + '=?');
                args.push(field(String(q[key])));
            }
        }
        for (const [key, op] of [
            ['from', '>='],
            ['to', '<='],
        ]) {
            if (q[key] !== undefined) {
                const time = Number(q[key]);
                if (!Number.isSafeInteger(time))
                    deny(400);
                where.push('r.acceptedAt' + op + '?');
                args.push(time);
            }
        }
        if (q.before !== undefined) {
            const stamp = Number(q.before);
            if (!Number.isSafeInteger(stamp))
                deny(400);
            where.push('(r.acceptedAt<? OR (r.acceptedAt=? AND r.runId<?))');
            args.push(stamp, stamp, field(q.afterId));
        }
        return this.sql('SELECT ' +
            runFields +
            ', ' +
            statusExpr +
            ' AS status FROM runs r LEFT JOIN compensations c ON c.root=r.runId ' +
            (where.length ? 'WHERE ' + where.join(' AND ') : '') +
            ' ORDER BY r.acceptedAt DESC,r.runId DESC LIMIT 50').all(...args);
    }
    detail(host, id) {
        let run = this.list({ id })[0];
        if (!run) {
            const owner = this.sql('SELECT runId FROM recoveryPoints WHERE attempt=? UNION ALL SELECT root FROM compensations WHERE id=? UNION ALL SELECT root FROM compensationRetries WHERE attempt=?').get(id, id, id);
            if (!owner)
                return deny(404);
            id = String(owner.runId);
            run = this.list({ id })[0];
        }
        if (!run)
            return deny(404);
        const effects = host.effects(id), calls = host
            .relations(id)
            .map(({ parent, child, node, batch, childState }) => ({ parent, child, node, batch, childState }));
        const recovery = this.sql('SELECT failure,node,attempt,outcome,(data IS NOT NULL AND expires>?) AS retained FROM recoveryPoints WHERE runId=? OR attempt=? ORDER BY rowid')
            .all(this.now(), id, id)
            .map(({ failure, node, attempt, outcome, retained }) => ({
            failure,
            node,
            attempt,
            outcome,
            retained,
        }));
        const comp = host.compensationInfo(id);
        const compensation = {
            id: comp.id,
            state: comp.state,
            retries: this.sql('SELECT failure,attempt FROM compensationRetries WHERE root=? ORDER BY failure').all(id),
            steps: comp.steps.map(({ child, status, priority, failure }) => ({ child, status, priority, failure })),
        };
        const transitions = host.transitions(id);
        const history = this.sql('SELECT status,startedAt FROM history WHERE id=? AND workflowId=?').get(id, String(run.workflowId));
        const wait = host.waitInfo(id);
        const approvals = this.approvals(id);
        const eventExpired = wait?.mode === 'event' && host.isWaitDue(Number(wait.dueAt));
        const mayRestore = run.state === 'finished' && !compensation.id &&
            (compensation.steps.length > 0 || recovery.some((point) => point.retained && !point.attempt));
        const publicationUnavailable = mayRestore && !host.canRestorePublication(String(run.workflowId), Number(run.revision));
        const version = digest(JSON.stringify([
            run, effects, recovery, compensation, transitions, wait?.token, eventExpired, publicationUnavailable,
        ]));
        return {
            run,
            effects,
            calls,
            recovery,
            compensation,
            transitions,
            history,
            version,
            approvals,
            waitingForEvent: wait?.mode === 'event',
            waitMode: wait?.mode,
            eventExpired,
            publicationUnavailable,
        };
    }
    guidance(host, detail, allowed) {
        const { run, effects, compensation, recovery, transitions, waitMode } = detail;
        const id = String(run.runId);
        const canceled = transitions.some((entry) => entry.reason === 'cancelRequested');
        const actions = [];
        let reason = String(run.status);
        if (run.state === 'finished' && run.status === 'finished')
            reason = String(run.outcome ?? 'finished');
        if (run.state === 'waiting' && waitMode)
            reason = waitMode === 'event' ? 'awaitingEvent' : 'awaitingTime';
        const failed = run.state === 'finished' && run.outcome === 'error';
        const redrivePoints = failed && !canceled && !compensation.id
            ? recovery.filter((point) => point.retained && !point.attempt)
            : [];
        const compensable = run.state === 'finished' && compensation.steps.length > 0 && !compensation.id;
        if (detail.eventExpired)
            reason = 'eventExpired';
        if (redrivePoints.length)
            reason = 'recoverableFailure';
        if (detail.publicationUnavailable)
            reason = 'publicationUnavailable';
        if (canceled && run.state !== 'finished' && run.state !== 'review')
            reason = 'cancelRequested';
        if (run.state === 'waiting' && waitMode === 'event' && !detail.eventExpired && !canceled && allowed.includes('resume'))
            actions.push({ op: 'resume' });
        // A finished run's effect is unknown only after a restore (ADR 0004 §7). It is settled
        // without reopening the run, so a keyed retry, which needs the run to send, is not offered.
        const settling = run.state === 'finished' || run.state === 'interrupted';
        if ((run.state === 'review' || settling) && allowed.includes('reconcile')) {
            for (const effect of effects) {
                if (effect.state !== 'unknown')
                    continue;
                const decisions = ['applied', 'notApplied'];
                if (!settling && !canceled && host.canRetryKeyed(id, String(effect.key)))
                    decisions.push('retryKeyed');
                actions.push({ op: 'reconcile', key: String(effect.key), node: String(effect.nodeId), decisions });
            }
        }
        if (!detail.publicationUnavailable && allowed.includes('redrive')) {
            for (const point of redrivePoints)
                actions.push({ op: 'redrive', failure: String(point.failure), node: String(point.node) });
        }
        if (allowed.includes('compensate')) {
            if (!detail.publicationUnavailable && compensable && !host.inspect(id).uncertain.length)
                actions.push({ op: 'compensate' });
            for (const step of compensation.steps) {
                if (step.status !== 'failed' || !step.failure)
                    continue;
                if (!compensation.retries.some((retry) => retry.failure === step.failure))
                    actions.push({ op: 'retryCompensation', failure: String(step.failure) });
            }
        }
        if (run.state !== 'finished' && run.state !== 'interrupted' && !canceled && allowed.includes('cancel'))
            actions.push({ op: 'cancel' });
        return { reason, actions };
    }
    recordAlerts(org, evaluate) {
        return this.atomic(() => {
            const active = evaluate(this.metrics());
            const changes = [];
            for (const kind of ['queue', 'review', 'compensation', 'heartbeat']) {
                const next = active.find((a) => a.kind === kind);
                const old = this.sql('SELECT run,active FROM operator_alerts WHERE kind=?').get(kind);
                if (next ? old?.active === 1 && old.run === next.run : !old?.active)
                    continue;
                const run = next ? next.run : old?.run == null ? null : String(old.run);
                this.sql('INSERT INTO operator_alerts VALUES(?,?,?,?) ON CONFLICT(kind) DO UPDATE SET run=excluded.run,active=excluded.active,stamp=excluded.stamp').run(kind, run, Number(Boolean(next)), this.now());
                changes.push({ kind, run, active: Boolean(next), organization: org });
            }
            return changes;
        });
    }
    metrics() {
        const now = this.now();
        const oldest = (state) => this.sql('SELECT runId,acceptedAt FROM runs WHERE state=? ORDER BY acceptedAt,runId LIMIT 1').get(state);
        const queue = oldest('queued');
        const review = this.sql('SELECT runId,stamp FROM review_clock ORDER BY stamp,runId LIMIT 1').get();
        const beat = this.sql('SELECT MAX(stamp) AS stamp FROM worker_health').get()?.stamp ?? null;
        const oldestOwner = this.shared
            ? this.sql("SELECT r.runId,COALESCE(w.stamp,r.startedAt) AS stamp FROM leases l JOIN runs r ON r.runId=l.id LEFT JOIN worker_health w ON w.worker=l.owner WHERE r.state='running' ORDER BY COALESCE(w.stamp,r.startedAt) LIMIT 1").get()
            : undefined;
        const failed = this.sql("SELECT count(*) AS n FROM compensationSteps WHERE status IN ('failed','manual')").get();
        const sample = this.sql("SELECT root FROM compensationSteps WHERE status IN ('failed','manual') LIMIT 1").get();
        return {
            now,
            recovered: this.sql('SELECT kind,run,stamp FROM operator_alerts WHERE active=0 ORDER BY stamp DESC').all(),
            lastHeartbeat: beat,
            oldestOwnerRun: oldestOwner?.runId ?? null,
            oldestOwnerHeartbeat: oldestOwner?.stamp ?? null,
            queueAgeMs: queue ? Math.max(0, now - Number(queue.acceptedAt)) : 0,
            queuedRun: queue?.runId ?? null,
            activeRun: oldest('running')?.runId ?? queue?.runId ?? null,
            reviewAgeMs: review ? Math.max(0, now - Number(review.stamp)) : 0,
            reviewRun: review?.runId ?? null,
            compensationFailures: Number(failed.n),
            compensationRun: sample?.root ?? null,
        };
    }
    /**
     * The approval requests a run waits or waited on, with what Draflow knows of each
     * (H-A10): whether the create reached the host, a cancel still on its way, when the next
     * query goes out and how many failed since the host last answered one. The operation ID
     * and the host's request ID let an operator find the request in the host. Answers and
     * reasons stay in the host.
     */
    approvals(runId) {
        return this.sql(`SELECT operationId,approvalStepId,occurrence,requestId,createState,cancelState,queryAt,queryFailures,decision
      FROM approval_bindings WHERE runId=? ORDER BY operationId,approvalStepId,occurrence`)
            .all(runId)
            .map(({ decision, ...binding }) => ({
            ...binding,
            result: decision === null ? null : (JSON.parse(String(decision)).result ?? null),
        }));
    }
    /**
     * The ledger's observations for operators (D-C1-5, the proposal's §12.3), read only when
     * the operator API asks: the monitor's sampling reads `metrics()` alone. Ages are in
     * milliseconds from the ledger's clock; each comes with the run it was measured on, so an
     * operator opens that run's detail for its operation and tenant instead of reading them
     * off a label. Totals count from the ledger's upgrade to version 11.
     */
    observations() {
        const now = this.now();
        const age = (stamp) => (stamp == null ? 0 : Math.max(0, now - Number(stamp)));
        // A run waits on an approval while its host wait holds the binding's key unanswered.
        const approvalWaits = `FROM continuations c JOIN approval_bindings b ON b.idempotencyKey=c.token
      JOIN runs r ON r.runId=c.runId WHERE c.mode='host' AND c.response IS NULL AND r.state='waiting'`;
        const approvals = this.sql(`SELECT count(*) AS n, count(*) FILTER (WHERE b.queryFailures>0) AS failing,
      min(c.runId) FILTER (WHERE b.queryFailures>0) AS failingrun ${approvalWaits}`).get();
        // Since its latest wait began: the run's newest waiting transition, read by index per run.
        // A run with none sorts last on both databases. The alias is ordered on outside its
        // query, as PostgreSQL requires.
        const oldestApproval = this.sql(`SELECT runId,since FROM (SELECT c.runId,(SELECT max(t.at) FROM transitions t
      WHERE t.runId=c.runId AND t.reason='waiting:host:approval') AS since ${approvalWaits}) w
      ORDER BY since IS NULL,since,runId LIMIT 1`).get();
        const cancels = this.sql("SELECT count(*) AS n, min(runId) AS pendingrun FROM approval_bindings WHERE cancelState='requested'").get();
        // Event and timer waits past their due time that the scheduler has not answered yet. A
        // canceled run keeps its wait until a worker ends it, but no scheduler answers it.
        const due = `FROM continuations c JOIN runs r ON r.runId=c.runId
      WHERE c.mode IN ('event','time') AND c.response IS NULL AND c.dueAt<=? AND r.state='waiting'
      AND NOT EXISTS(SELECT 1 FROM canceledRuns x WHERE x.runId=c.runId)`;
        const overdue = this.sql(`SELECT count(*) AS n ${due}`).get(now);
        const oldestDue = this.sql(`SELECT c.runId,c.dueAt ${due} ORDER BY c.dueAt,c.runId LIMIT 1`).get(now);
        // A wait that has its answer, in a run no worker has taken up again yet. Child and page
        // continuations have no token: they are not waits.
        const resumed = this.sql(`SELECT runId,since FROM (SELECT r.runId,(SELECT max(t.at) FROM transitions t WHERE t.runId=r.runId) AS since
      FROM runs r JOIN continuations c ON c.runId=r.runId
      WHERE r.state='queued' AND c.response IS NOT NULL AND c.token<>'') w
      ORDER BY since IS NULL,since,runId LIMIT 1`).get();
        const totals = Object.fromEntries(this.sql('SELECT name,value FROM ledger_counters').all().map(({ name, value }) => [String(name), Number(value)]));
        const total = (name) => totals[name] ?? 0;
        return {
            approvalWaits: Number(approvals.n),
            oldestApprovalWaitMs: age(oldestApproval?.since),
            oldestApprovalRun: oldestApproval?.runId ?? null,
            approvalQueriesFailing: Number(approvals.failing),
            approvalQueryFailingRun: approvals.failingrun ?? null,
            approvalCancelsPending: Number(cancels.n),
            approvalCancelPendingRun: cancels.pendingrun ?? null,
            overdueWaits: Number(overdue.n),
            overdueWaitMs: age(oldestDue?.dueAt),
            overdueWaitRun: oldestDue?.runId ?? null,
            resumeLagMs: age(resumed?.since),
            resumeLagRun: resumed?.runId ?? null,
            deliveryConflicts: total('conflict:delivery'),
            duplicates: {
                deliveries: total('duplicate:delivery'),
                businessDeliveries: total('duplicate:businessDelivery'),
                approvalDecisions: total('duplicate:approvalDecision'),
            },
            versionConflicts: {
                hostCommands: total('conflict:hostCommand'),
                operator: total('conflict:operator'),
            },
        };
    }
    execute(host, principal, q) {
        if (!host.organization || principal.organization !== host.organization || !validPolicy(principal))
            return deny(403);
        try {
            return this.authorized(host, principal, q);
        }
        catch (error) {
            const op = q.op;
            if (typeof op === 'string' &&
                [
                    'resume',
                    'cancel',
                    'redrive',
                    'compensate',
                    'retryCompensation',
                    'reconcile',
                    'publish',
                    'activate',
                    'release',
                    'releaseWithHttpGrants',
                    'start',
                    'membership',
                    'credentials',
                ].includes(op)) {
                try {
                    this.atomic(() => {
                        const target = typeof q.target === 'string' ? q.target : '';
                        const known = this.sql('SELECT 1 FROM runs WHERE runId=? UNION ALL SELECT 1 FROM publications WHERE workflowId=? LIMIT 1').get(target, target);
                        const status = error instanceof OperatorError ? error.status : 400;
                        // A decision taken on a detail that has changed since, or a request ID reused.
                        if (status === 409)
                            this.sql('INSERT INTO ledger_counters VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=ledger_counters.value+1').run('conflict:operator');
                        this.sql('INSERT INTO operator_audit VALUES(?,?,?,?,?,?,?,?,?,?)').run('rejected:' + randomUUID(), field(principal.actor), principal.organization, op, known ? target : 'sha256:' + digest(target), reasons.includes(String(q.reason)) ? String(q.reason) : 'unspecified', this.now(), '', JSON.stringify({ status }), '{}');
                    });
                }
                catch {
                    /* Never turn a failed mutation into a success if the audit store is unavailable. */
                }
            }
            throw error;
        }
    }
    authorized(host, principal, q) {
        return this.atomic(() => {
            const actor = field(principal.actor);
            const stored = this.sql('SELECT policy FROM memberships WHERE actor=?').get(actor);
            const policy = stored ? JSON.parse(String(stored.policy)) : principal;
            if (!validPolicy(policy) || policy.role === 'disabled')
                return deny(403);
            const allowed = [...permissions[policy.role], ...(policy.grants ?? [])];
            const op = field(q.op);
            if (op === 'preview' || op === 'checkHttpGrants') {
                if (!allowed.includes('publish'))
                    return deny(403);
                if (op === 'checkHttpGrants')
                    return q.compareActive === true ? host.compareHttpGrants(q.workflow) : host.checkHttpGrants(q.workflow);
                return q.compareActive === true ? host.comparePublication(q.workflow) : host.previewPublication(q.workflow);
            }
            if (['session', 'list', 'detail', 'metrics', 'audit', 'history'].includes(op)) {
                if (op === 'session')
                    return { actor, organization: principal.organization, role: policy.role, allowed };
                if (op === 'list')
                    return this.list(q);
                if (op === 'detail') {
                    const detail = this.detail(host, field(q.id));
                    return { ...detail, guidance: this.guidance(host, detail, allowed) };
                }
                if (op === 'metrics')
                    return { ...this.metrics(), ...this.observations() };
                if (op === 'history')
                    return this.sql('SELECT id,workflowId,startedAt,status FROM history WHERE workflowId=? ORDER BY startedAt DESC,rowid DESC LIMIT 50').all(field(q.workflow));
                const filters = [], values = [];
                if (q.target) {
                    filters.push('target=?');
                    values.push(field(q.target));
                }
                if (q.before !== undefined) {
                    const stamp = Number(q.before);
                    if (!Number.isSafeInteger(stamp))
                        return deny(400);
                    filters.push('(stamp<? OR (stamp=? AND request<?))');
                    values.push(stamp, stamp, field(q.afterRequest));
                }
                return this.sql('SELECT request,actor,organization,action,target,reason,stamp,result,changeinfo FROM operator_audit ' +
                    (filters.length ? 'WHERE ' + filters.join(' AND ') : '') +
                    ' ORDER BY stamp DESC,request DESC LIMIT 100').all(...values);
            }
            const permission = op === 'retryCompensation' ? 'compensate' : op;
            if (!allowed.includes(permission) || permission === 'read')
                return deny(403);
            const target = field(q.target), request = field(q.request, 80), reason = field(q.reason);
            if (!/^[a-zA-Z0-9_-]{12,80}$/.test(request) || !reasons.includes(reason))
                return deny(400);
            const fingerprint = digest(JSON.stringify(q));
            const prior = this.sql('SELECT actor,fingerprint,result FROM operator_audit WHERE request=?').get(request);
            if (prior) {
                if (prior.actor !== actor || prior.fingerprint !== fingerprint)
                    return deny(409);
                return JSON.parse(String(prior.result));
            }
            let result = true;
            let change = {};
            if (['resume', 'cancel', 'redrive', 'compensate', 'retryCompensation', 'reconcile'].includes(op)) {
                const current = this.detail(host, target);
                if (current.run.runId !== target || current.version !== q.version)
                    return deny(409);
            }
            switch (op) {
                case 'membership': {
                    if (!validPolicy(q.policy))
                        return deny(400);
                    change = { role: q.policy.role, grants: q.policy.grants ?? [] };
                    this.sql('INSERT INTO memberships VALUES(?,?) ON CONFLICT(actor) DO UPDATE SET policy=excluded.policy').run(target, JSON.stringify(change));
                    break;
                }
                case 'credentials': {
                    if (typeof q.enabled !== 'boolean' || !host.credentialIds.includes(target))
                        return deny(400);
                    const version = q.credentialVersion === undefined
                        ? (this.credentialAccess(target)?.version ?? null)
                        : q.credentialVersion;
                    if (version !== null &&
                        (typeof version !== 'string' || !host.credentialVersions(target).includes(version)))
                        return deny(400);
                    this.sql('INSERT INTO credential_access VALUES(?,?,?) ON CONFLICT(credential) DO UPDATE SET enabled=excluded.enabled,version=excluded.version').run(target, Number(q.enabled), version);
                    change = { enabled: q.enabled, version };
                    break;
                }
                case 'release':
                case 'releaseWithHttpGrants': {
                    if (typeof q.review !== 'string' || !/^[a-f0-9]{64}$/.test(q.review))
                        return deny(400);
                    const workflow = parseWorkflow(q.workflow);
                    if (workflow.id !== target)
                        return deny(400);
                    const current = host.comparePublication(workflow);
                    if (current.review !== q.review)
                        return deny(409);
                    if (op === 'releaseWithHttpGrants') {
                        const { triggers } = host.checkHttpGrants(workflow);
                        const blocked = triggers.some(({ effects }) => effects.some(({ grantStatus }) => grantStatus !== undefined && grantStatus !== 'matched' && grantStatus !== 'anonymous'));
                        if (blocked)
                            return deny(422);
                    }
                    result = host.publish(workflow);
                    host.activate(target, result);
                    change = { previousRevision: current.activeRevision, revision: result };
                    break;
                }
                case 'publish': {
                    const workflow = q.workflow;
                    if (workflow?.id !== target)
                        return deny(400);
                    result = host.publish(workflow);
                    break;
                }
                case 'activate':
                    host.activate(target, Number(q.revision));
                    change = { revision: Number(q.revision) };
                    break;
                case 'start':
                    // The audit transaction deduplicates operator commands independently of incoming events.
                    result = host.accept(target, field(q.trigger), { items: [{ json: {} }] });
                    break;
                case 'cancel':
                    result = host.cancel(target);
                    break;
                case 'resume': {
                    const wait = host.waitInfo(target);
                    if (wait?.mode !== 'event')
                        return deny(409);
                    result = host.resolveWait(target, String(wait.token), 'event', {});
                    break;
                }
                case 'redrive':
                    result = host.redrive(target, field(q.failure));
                    change = { failure: q.failure };
                    break;
                case 'compensate':
                    result = host.compensate(target);
                    break;
                case 'retryCompensation':
                    result = host.retryCompensation(target, field(q.failure));
                    change = { failure: q.failure };
                    break;
                case 'reconcile': {
                    if (q.decision !== 'applied' && q.decision !== 'notApplied' && q.decision !== 'retryKeyed')
                        return deny(400);
                    result = host.reconcile(target, field(q.key), q.decision, (q.result ?? {}));
                    change = { decision: q.decision, key: q.key };
                    break;
                }
                default:
                    return deny(400);
            }
            if (result === false)
                return deny(409);
            this.sql('INSERT INTO operator_audit VALUES(?,?,?,?,?,?,?,?,?,?)').run(request, actor, principal.organization, op, target, reason, this.now(), fingerprint, JSON.stringify(result), JSON.stringify(change));
            return result;
        });
    }
}
//# sourceMappingURL=operator-store.js.map