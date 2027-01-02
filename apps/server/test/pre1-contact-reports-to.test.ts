import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, type Db, type Q } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { invalidateTenantPolicy } from '../src/authz.ts';
import { inspectAnonymizedContacts } from '../src/contact-anonymize-inspect-cli.ts';
import { runContactReanonymize } from '../src/contact-reanonymize-cli.ts';
import { inspectMergeOrphans, isValidOrphanSnapshot } from '../src/merge-orphan-inspect-cli.ts';
import { setAttachmentStorageForTest } from '../src/modules/attachments.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_pre1_reports_to';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let db2: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

const CFG = { host: '127.0.0.1', port: 55440, database: DB };
const SYNTHETIC_ENV: Record<string, string> = {
  ROCK_DB: DB,
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'test-po',
  ROCK_SYNTHETIC_ONLY_PURPOSE: 'pre1-reports-to-test',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2035-12-31T23:59:59+09:00',
};

before(async () => {
  enableSyntheticTestPolicy({ mcp: true });
  await setup(DB, true);
  db = openDb(DB);
  db2 = openDb(DB);
  app = createApp(db);
});

after(async () => {
  invalidateTenantPolicy(TENANT);
  clearTestPolicyEnv();
  await db2.close();
  await db.close();
});

async function callWith(
  targetApp: ReturnType<typeof createApp>,
  user: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await targetApp.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, body: json, text };
}

const call = (user: string | null, method: string, path: string, body?: unknown) => callWith(app, user, method, path, body);
const one = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows[0];
const rows = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows;
const idOf = async (sql: string, p: unknown[] = []) => (await db.write((q) => q(sql, p))).rows[0].id as string;

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  if (signal?.aborted) { res(); return; }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    res();
  }, ms);
  const onAbort = () => { clearTimeout(timer); res(); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

async function waitForSpecificBlocked(holderPid: number, getContenderPids: () => number[], signal: AbortSignal, timeoutMs = 4000): Promise<number> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (signal.aborted) throw new Error('polling aborted');
    const pids = getContenderPids().filter((p) => p !== holderPid);
    if (pids.length > 0) {
      const r = await one(
        `select pid::int as pid from pg_stat_activity
          where datname = current_database() and pid = any($2::int[]) and $1 = any(pg_blocking_pids(pid)) limit 1`,
        [holderPid, pids],
      );
      if (signal.aborted) throw new Error('polling aborted');
      if (r?.pid) return Number(r.pid);
    }
    await delay(15, signal);
  }
  throw new Error(`timed out waiting for contention on PID ${holderPid}`);
}

function wrapDbPauseAfterSql(base: Db, sqlMatch: string, onReached: (pid: number) => void, gate: Promise<void>): Db {
  let paused = false;
  const wrapCore = (core: NonNullable<Db['app']>): NonNullable<Db['app']> => ({
    read: core.read.bind(core),
    close: core.close.bind(core),
    write: <T>(fn: (q: Q) => Promise<T>): Promise<T> => core.write((q: Q) => fn(async (sql, params) => {
      const r = await q(sql, params);
      if (!paused && sql.includes(sqlMatch)) {
        paused = true;
        const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
        onReached(pid);
        await gate;
      }
      return r;
    })),
  });
  return { ...wrapCore(base), app: base.app ? wrapCore(base.app) : undefined };
}

function wrapDbTrackWritePids(base: Db, onPid: (pid: number) => void): Db {
  const wrapCore = (core: NonNullable<Db['app']>): NonNullable<Db['app']> => ({
    read: core.read.bind(core),
    close: core.close.bind(core),
    write: <T>(fn: (q: Q) => Promise<T>): Promise<T> => core.write(async (q: Q) => {
      const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      onPid(pid);
      return fn(q);
    }),
  });
  return { ...wrapCore(base), app: base.app ? wrapCore(base.app) : undefined };
}

async function runRealContention<H, C>(
  label: string,
  holderSqlMatch: string,
  startHolder: (holderApp: ReturnType<typeof createApp>) => Promise<H>,
  startContender: (contenderApp: ReturnType<typeof createApp>) => Promise<C>,
  timeoutMs = 5000,
): Promise<{ holder: H; contender: C; holderPid: number; contenderPid: number }> {
  const reached = deferred<number>();
  const release = deferred<void>();
  const pollAbort = new AbortController();
  const contenderPids: number[] = [];
  let timedOut = false;

  const holderApp = createApp(wrapDbPauseAfterSql(db, holderSqlMatch, (pid) => reached.resolve(pid), release.promise));
  const contenderApp = createApp(wrapDbTrackWritePids(db2, (pid) => contenderPids.push(pid)));
  const watchdog = setTimeout(() => { timedOut = true; pollAbort.abort(); release.resolve(); }, timeoutMs);

  const holderP = Promise.resolve().then(() => startHolder(holderApp));
  let contenderP: Promise<C> | undefined;
  let pollP: Promise<number> | undefined;
  try {
    const holderPid = await Promise.race([
      reached.promise,
      holderP.then(() => { throw new Error(`[${label}] holder exited before pause`); }),
    ]);
    contenderP = Promise.resolve().then(() => startContender(contenderApp));
    pollP = waitForSpecificBlocked(holderPid, () => contenderPids, pollAbort.signal, 4000);
    const contenderPid = await Promise.race([
      pollP,
      contenderP.then(() => { throw new Error(`[${label}] contender finished before blocking on PID ${holderPid}`); }),
    ]);
    assert.notEqual(contenderPid, holderPid);
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    const [holder, contender] = await Promise.all([holderP, contenderP]);
    assert.equal(timedOut, false, `[${label}] timed out`);
    return { holder, contender, holderPid, contenderPid };
  } finally {
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    await Promise.allSettled([holderP, ...(contenderP ? [contenderP] : []), ...(pollP ? [pollP] : [])]);
  }
}

async function newAccount(name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/accounts', { name, ownerId });
  assert.equal(r.status, 201, r.text);
  return r.body.id;
}

async function newContact(accountId: string, name: string, ownerId = USER.aoki): Promise<{ id: string; version: number }> {
  const r = await call(USER.director, 'POST', '/contacts', { accountId, name, ownerId });
  assert.equal(r.status, 201, r.text);
  return { id: r.body.id, version: r.body.version };
}

async function newDeal(accountId: string, name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/deals', { accountId, name, stage: 'discovery', amount: 100000, closeDate: '2027-06-30', ownerId });
  assert.equal(r.status, 201, r.text);
  return r.body.id;
}

async function addRole(dealId: string, contactId: string, role: string, note = '', isPrimary = false) {
  const tok = (await call(USER.director, 'GET', `/deals/${dealId}/contacts`)).body.contactRolesToken as string;
  const r = await call(USER.director, 'POST', `/deals/${dealId}/contacts`, { contactId, role, isPrimary, note, contactRolesToken: tok });
  assert.equal(r.status, 201, r.text);
  return r.body;
}

function stripErrorId(body: any) {
  if (!body || typeof body !== 'object') return body;
  const { errorId: _ignored, ...rest } = body;
  return rest;
}

test('R-1/R-2/R-16: relation-map API, external roles separation, uniform INVALID_REPORTS_TO for all invalid reasons, and depth 20 allowed vs 21 rejected', async () => {
  const acc = await newAccount('PRE1人脈商社');
  const otherAcc = await newAccount('PRE1他社');
  const boss = await newContact(acc, '部長');
  const mgr = await newContact(acc, '課長');
  const staff = await newContact(acc, '担当');
  const anon = await newContact(acc, '匿名候補');
  const archived = await newContact(acc, 'アーカイブ候補');
  const hidden = await newContact(acc, '不可視候補', USER.koyanagi);
  const crossAcc = await newContact(otherAcc, '他社担当');
  const crossHidden = await newContact(otherAcc, '他社不可視', USER.koyanagi);

  await db.write((q) => q("update rock.contact set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '', custom = '{}'::jsonb, is_primary = false, anonymized_at = now() where id = $1", [anon.id]));
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [archived.id]));

  // Valid link: mgr -> boss, staff -> mgr
  const setMgr = await call(USER.aoki, 'PUT', `/contacts/${mgr.id}/reports-to`, { version: mgr.version, reportsToContactId: boss.id });
  assert.equal(setMgr.status, 200, setMgr.text);
  assert.equal(setMgr.body.reportsToContactId, boss.id);
  const setStaff = await call(USER.aoki, 'PUT', `/contacts/${staff.id}/reports-to`, { version: staff.version, reportsToContactId: mgr.id });
  assert.equal(setStaff.status, 200, setStaff.text);

  // Deal relation map with in-account + external visible + external invisible contacts
  const dealId = await newDeal(acc, 'PRE1商談');
  await addRole(dealId, boss.id, 'decision_maker', '決裁メモ', true);
  await addRole(dealId, crossAcc.id, 'influencer', '他社メモ', false);
  await addRole(dealId, crossHidden.id, 'evaluator', '秘密メモ', false);

  const mapByDeal = await call(USER.aoki, 'GET', `/deals/${dealId}/relation-map`);
  assert.equal(mapByDeal.status, 200, mapByDeal.text);
  assert.equal(mapByDeal.body.selectedDeal.id, dealId);
  assert.equal(mapByDeal.body.selectedDeal.canEditRoles, true);
  assert.ok(mapByDeal.body.selectedDeal.contactRolesToken);
  assert.equal(mapByDeal.body.inAccountRoles.length, 1);
  assert.equal(mapByDeal.body.inAccountRoles[0].contactId, boss.id);
  assert.equal(mapByDeal.body.externalRoles.length, 1, 'invisible external role must not be returned');
  assert.equal(mapByDeal.body.externalRoles[0].contactId, crossAcc.id);
  assert.equal(mapByDeal.body.externalRoles[0].accountId, otherAcc);

  // Account map without dealId has no roles; with dealId overlays roles
  const mapAccNoDeal = await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map`);
  assert.equal(mapAccNoDeal.status, 200);
  assert.equal(mapAccNoDeal.body.selectedDeal, null);
  assert.deepEqual(mapAccNoDeal.body.inAccountRoles, []);
  const mapAccWithDeal = await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map?dealId=${dealId}`);
  assert.equal(mapAccWithDeal.status, 200);
  assert.equal(mapAccWithDeal.body.inAccountRoles.length, 1);
  assert.equal(mapAccWithDeal.body.externalRoles.length, 1);

  // Cross-account dealId rejected with 404 and must NOT record either account or deal NOT_VISIBLE denial audits (P2-8 / P2-R2-3)
  const accDenyBefore = Number((await one("select count(*)::int as n from rock.audit_event where action = 'account.relation_map.read' and outcome = 'denied' and object_id = $1", [acc])).n);
  const dealDenyBefore = Number((await one("select count(*)::int as n from rock.audit_event where action = 'deal.relation_map.read' and outcome = 'denied'")).n);
  const otherDealId = await newDeal(otherAcc, '他社商談');
  assert.equal((await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map?dealId=${otherDealId}`)).status, 404);
  assert.equal((await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map?dealId=${randomUUID()}`)).status, 404);
  const accDenyAfter = Number((await one("select count(*)::int as n from rock.audit_event where action = 'account.relation_map.read' and outcome = 'denied' and object_id = $1", [acc])).n);
  const dealDenyAfter = Number((await one("select count(*)::int as n from rock.audit_event where action = 'deal.relation_map.read' and outcome = 'denied'")).n);
  assert.equal(accDenyAfter, accDenyBefore, 'missing or cross-account dealId must not record account denial audit');
  assert.equal(dealDenyAfter, dealDenyBefore, 'visible cross-account dealId or missing dealId must not record deal NOT_VISIBLE denial audit');

  // P2-R3-2: visible won deal whose account is archived returns 404 WITHOUT recording deal or account NOT_VISIBLE denial audits
  const archAcc = await newAccount('PRE1アーカイブ取引先');
  const wonDealId = await newDeal(archAcc, 'PRE1受注済み商談');
  const wonDealCur = (await call(USER.director, 'GET', `/deals/${wonDealId}`)).body;
  const winRes = await call(USER.director, 'PATCH', `/deals/${wonDealId}`, { version: wonDealCur.version, stage: 'won' });
  assert.equal(winRes.status, 200, winRes.text);
  const archAccCur = (await call(USER.director, 'GET', `/accounts/${archAcc}`)).body;
  const archAccRes = await call(USER.director, 'POST', `/accounts/${archAcc}/archive`, { version: archAccCur.version });
  assert.equal(archAccRes.status, 200, archAccRes.text);
  const archDenyBefore = Number((await one("select count(*)::int as n from rock.audit_event where outcome = 'denied' and action in ('deal.relation_map.read', 'account.relation_map.read')")).n);
  const archMapRes = await call(USER.aoki, 'GET', `/deals/${wonDealId}/relation-map`);
  assert.equal(archMapRes.status, 404, archMapRes.text);
  const archDenyAfter = Number((await one("select count(*)::int as n from rock.audit_event where outcome = 'denied' and action in ('deal.relation_map.read', 'account.relation_map.read')")).n);
  assert.equal(archDenyAfter, archDenyBefore, 'archived account on visible won deal must not record denial audit');

  // P3-9: malformed JSON on invisible/missing contact still returns 404 (not 400)
  const badJsonMissing = await app.request(`/api/contacts/${randomUUID()}/reports-to`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: '{broken',
  });
  assert.equal(badJsonMissing.status, 404);
  const badJsonHidden = await app.request(`/api/contacts/${hidden.id}/reports-to`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: '{broken',
  });
  assert.equal(badJsonHidden.status, 404);

  // R-2: All invalid candidate reasons produce byte-identical response (excluding errorId)
  const invalidCandidates: Array<[string, string]> = [
    ['missing', randomUUID()],
    ['malformed', 'not-a-uuid'],
    ['invisible', hidden.id],
    ['cross_account', crossAcc.id],
    ['archived', archived.id],
    ['anonymized', anon.id],
    ['self', staff.id],
    ['cycle', staff.id], // tested separately on boss below
  ];
  const baselineErr = stripErrorId((await call(USER.aoki, 'PUT', `/contacts/${staff.id}/reports-to`, { version: setStaff.body.version, reportsToContactId: invalidCandidates[0][1] })).body);
  assert.equal(baselineErr.code, 'INVALID_REPORTS_TO');
  for (const [reason, candId] of invalidCandidates.slice(1, 7)) {
    const r = await call(USER.aoki, 'PUT', `/contacts/${staff.id}/reports-to`, { version: setStaff.body.version, reportsToContactId: candId });
    assert.equal(r.status, 422, `${reason}: ${r.text}`);
    assert.deepEqual(stripErrorId(r.body), baselineErr, `reason ${reason} must match baseline INVALID_REPORTS_TO exactly`);
  }
  const cycleRes = await call(USER.aoki, 'PUT', `/contacts/${boss.id}/reports-to`, { version: boss.version, reportsToContactId: staff.id });
  assert.equal(cycleRes.status, 422);
  assert.deepEqual(stripErrorId(cycleRes.body), baselineErr, 'cycle must match baseline INVALID_REPORTS_TO');

  // Depth 20 allowed, depth 21 rejected with identical INVALID_REPORTS_TO
  const chain: Array<{ id: string; version: number }> = [];
  for (let i = 0; i < 21; i += 1) chain.push(await newContact(acc, `階層${i + 1}`));
  for (let i = 1; i < 20; i += 1) {
    const r = await call(USER.aoki, 'PUT', `/contacts/${chain[i].id}/reports-to`, { version: chain[i].version, reportsToContactId: chain[i - 1].id });
    assert.equal(r.status, 200, `depth ${i + 1} should succeed: ${r.text}`);
  }
  const depth21 = await call(USER.aoki, 'PUT', `/contacts/${chain[20].id}/reports-to`, { version: chain[20].version, reportsToContactId: chain[19].id });
  assert.equal(depth21.status, 422, depth21.text);
  assert.deepEqual(stripErrorId(depth21.body), baselineErr, 'depth 21 must match baseline INVALID_REPORTS_TO');

  // Audit never stores old/new manager IDs
  const audit = await one("select detail from rock.audit_event where action = 'contact.reports_to.update' and object_id = $1 order by id desc limit 1", [mgr.id]);
  assert.deepEqual(audit.detail, { fields: ['reports_to_contact_id'] });
  const deniedAudits = await rows("select detail from rock.audit_event where action = 'contact.reports_to.update' and outcome = 'denied' and object_id = $1", [staff.id]);
  assert.equal(deniedAudits.length, 0, 'INVALID_REPORTS_TO must not write candidate ID or reason into audit');
});

test('R-3/R-13 (4): concurrent A->B / B->A never leaves cycle; reports-to vs contact merge in both orders', async () => {
  const acc = await newAccount('PRE1並行商社');

  // R-3: Simultaneous A->B and B->A
  const a = await newContact(acc, 'A');
  const b = await newContact(acc, 'B');
  const rCycle = await runRealContention(
    'R-3-concurrent-cycle',
    'update rock.contact set reports_to_contact_id',
    (hApp) => callWith(hApp, USER.aoki, 'PUT', `/contacts/${a.id}/reports-to`, { version: a.version, reportsToContactId: b.id }),
    (cApp) => callWith(cApp, USER.aoki, 'PUT', `/contacts/${b.id}/reports-to`, { version: b.version, reportsToContactId: a.id }),
  );
  assert.equal(rCycle.holder.status, 200);
  assert.equal(rCycle.contender.status, 422);
  assert.equal(rCycle.contender.body.code, 'INVALID_REPORTS_TO');
  const abState = await rows('select id, reports_to_contact_id from rock.contact where id = any($1::uuid[]) order by id', [[a.id, b.id]]);
  const edges = abState.filter((r) => r.reports_to_contact_id !== null);
  assert.equal(edges.length, 1, 'exactly one edge may commit');

  // R-13 (4) Order 1: reports-to holds hierarchy lock -> contact merge waits, then sees new edge and rejects cycle
  const p1 = await newContact(acc, 'P1');
  const d1 = await newContact(acc, 'D1');
  const x1 = await newContact(acc, 'X1');
  await call(USER.director, 'PUT', `/contacts/${x1.id}/reports-to`, { version: x1.version, reportsToContactId: d1.id });
  const rOrder1 = await runRealContention(
    'R-13-4-reports-to-first',
    'update rock.contact set reports_to_contact_id',
    (hApp) => callWith(hApp, USER.director, 'PUT', `/contacts/${p1.id}/reports-to`, { version: p1.version, reportsToContactId: x1.id }),
    (cApp) => callWith(cApp, USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: p1.id, duplicateIds: [d1.id] }),
  );
  assert.equal(rOrder1.holder.status, 200);
  assert.equal(rOrder1.contender.status, 422);
  assert.equal(rOrder1.contender.body.code, 'CONTACT_MERGE_HIERARCHY');

  // R-13 (4) Order 2: contact merge holds hierarchy lock -> reports-to waits, then sees merged/archived duplicate and returns INVALID_REPORTS_TO
  const p2 = await newContact(acc, 'P2');
  const d2 = await newContact(acc, 'D2');
  const s2 = await newContact(acc, 'S2');
  const rOrder2 = await runRealContention(
    'R-13-4-merge-first',
    'update rock.contact set archived_at = now(), reports_to_contact_id = null',
    (hApp) => callWith(hApp, USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: p2.id, duplicateIds: [d2.id] }),
    (cApp) => callWith(cApp, USER.director, 'PUT', `/contacts/${s2.id}/reports-to`, { version: s2.version, reportsToContactId: d2.id }),
  );
  assert.equal(rOrder2.holder.status, 200);
  assert.equal(rOrder2.contender.status, 422);
  assert.equal(rOrder2.contender.body.code, 'INVALID_REPORTS_TO');

  // R-13 (4) reports-to vs retention (both orders via rock.contact_hierarchy lock)
  const bossR1 = await newContact(acc, '保持上司1');
  const oldR1 = await newContact(acc, '保持対象1');
  await db.write((q) => q("update rock.contact set updated_at = now() - interval '1300 days' where id = $1", [oldR1.id]));
  const preR1 = (await call(USER.director, 'GET', '/retention')).body;
  const rr1 = await runRealContention(
    'R-13-4-reports-to-then-retention',
    'update rock.contact set reports_to_contact_id',
    (hApp) => callWith(hApp, USER.director, 'PUT', `/contacts/${oldR1.id}/reports-to`, { version: oldR1.version, reportsToContactId: bossR1.id }),
    (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', {
      confirm: true, kinds: ['contacts'], confirmedKinds: ['contacts'], confirmedPolicy: preR1.policy, confirmedContacts: preR1.preview.contacts,
    }),
  );
  assert.equal(rr1.holder.status, 200);
  assert.equal(rr1.contender.status, 200);
  assert.equal(rr1.contender.body.counts.contacts, 0, 'reports-to updated_at must exclude contact from retention');
  assert.equal((await one('select anonymized_at, reports_to_contact_id from rock.contact where id = $1', [oldR1.id])).anonymized_at, null);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [oldR1.id])).reports_to_contact_id, bossR1.id);

  const bossR2 = await newContact(acc, '保持上司2');
  const oldR2 = await newContact(acc, '保持対象2');
  await db.write((q) => q("update rock.contact set updated_at = now() - interval '1300 days' where id = $1", [oldR2.id]));
  const preR2 = (await call(USER.director, 'GET', '/retention')).body;
  const rr2 = await runRealContention(
    'R-13-4-retention-then-reports-to',
    'update rock.contact c',
    (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', {
      confirm: true, kinds: ['contacts'], confirmedKinds: ['contacts'], confirmedPolicy: preR2.policy, confirmedContacts: preR2.preview.contacts,
    }),
    (cApp) => callWith(cApp, USER.director, 'PUT', `/contacts/${oldR2.id}/reports-to`, { version: oldR2.version, reportsToContactId: bossR2.id }),
  );
  assert.equal(rr2.holder.status, 200);
  assert.equal(rr2.holder.body.counts.contacts, 1);
  assert.equal(rr2.contender.status, 422);
  assert.equal(rr2.contender.body.code, 'CONTACT_ANONYMIZED');
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [oldR2.id])).reports_to_contact_id, null);

  // P2-R2-1 & P2-R2-2: real lock contention checks for (a) case create vs handover, and (b) task update (accountId: null, contactId) vs account merge
  const accC = await newAccount('PRE1ロック順商社');
  const accCDst = await newAccount('PRE1ロック順統合先');
  const ctC = await newContact(accC, 'ロック順担当');
  const taskC = await call(USER.director, 'POST', '/tasks', { title: 'ロック順タスク', accountId: accC, contactId: ctC.id });
  assert.equal(taskC.status, 201, taskC.text);
  const taskId = taskC.body.id;

  // (a) case create vs handover (pause right after contact FOR KEY SHARE, before case INSERT / app_user FK checks)
  const rCaseHo = await runRealContention(
    'P2-R2-1-case-create-vs-handover',
    'from rock.contact ct',
    (hApp) => callWith(hApp, USER.aoki, 'POST', '/cases', { accountId: accC, contactId: ctC.id, subject: '競合ケース' }),
    (cApp) => callWith(cApp, USER.director, 'POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER.koyanagi, resources: ['contacts'] }),
  );
  assert.equal(rCaseHo.holder.status, 201, rCaseHo.holder.text);
  assert.equal(rCaseHo.contender.status, 200, rCaseHo.contender.text);

  // (b) task update (accountId: null, contactId: ctC.id) vs account merge
  const rTaskMerge = await runRealContention(
    'P2-R2-2-task-update-vs-account-merge',
    'update rock.contact set account_id =',
    (hApp) => callWith(hApp, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: accCDst, duplicateIds: [accC] }),
    (cApp) => callWith(cApp, USER.director, 'PATCH', `/tasks/${taskId}`, { version: 1, accountId: null, contactId: ctC.id }),
  );
  assert.equal(rTaskMerge.holder.status, 200, rTaskMerge.holder.text);
  assert.equal(rTaskMerge.contender.status, 409, rTaskMerge.contender.text); // task row version bumped by account merge
  assert.notEqual(rTaskMerge.contender.body?.code, 'LOCK_CONFLICT', 'task update must hit optimistic version conflict, not LOCK_CONFLICT');
  assert.equal(rTaskMerge.contender.body?.error, 'ほかの人が先に更新しました。最新の内容を読み直してください。');

  // (c) reverse order: task update starts first (holds contact_hierarchy -> task), account merge waits and succeeds without deadlock
  const accC2 = await newAccount('PRE1ロック順商社2');
  const accC2Dst = await newAccount('PRE1ロック順統合先2');
  const ctC2 = await newContact(accC2, 'ロック順担当2');
  const taskC2 = await call(USER.director, 'POST', '/tasks', { title: 'ロック順タスク2', accountId: accC2, contactId: ctC2.id });
  assert.equal(taskC2.status, 201, taskC2.text);
  const rTaskFirst = await runRealContention(
    'P2-R2-2-task-first-vs-account-merge',
    'update rock.task set title =',
    (hApp) => callWith(hApp, USER.director, 'PATCH', `/tasks/${taskC2.body.id}`, { version: 1, accountId: null, contactId: ctC2.id }),
    (cApp) => callWith(cApp, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: accC2Dst, duplicateIds: [accC2] }),
  );
  assert.equal(rTaskFirst.holder.status, 200, rTaskFirst.holder.text);
  assert.equal(rTaskFirst.contender.status, 200, rTaskFirst.contender.text);

  // P2-R3-1: 3-transaction contention test (account merge + contact attachment upload + accounts-only handover)
  const memStore = new Map<string, Uint8Array>();
  const uploadContactAttachment = async (targetApp: ReturnType<typeof createApp>, user: string, contactId: string) => {
    const form = new FormData();
    form.set('objectType', 'contact');
    form.set('objectId', contactId);
    form.set('file', new File([Buffer.from('hello')], 'memo.txt', { type: 'text/plain' }));
    const res = await targetApp.request('/api/attachments', {
      method: 'POST',
      headers: { 'x-rock-user': user },
      body: form,
    });
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { status: res.status, body: json, text };
  };
  const db3 = openDb(DB);
  setAttachmentStorageForTest({
    backend: 'local',
    put: async (key, body) => { memStore.set(key, body); },
    get: async (key) => { const v = memStore.get(key); if (!v) throw new Error('missing'); return v; },
    del: async (key) => { memStore.delete(key); },
  });
  try {
    const runThreeWay = async <H, C1, C2>(
      label: string,
      holderSqlMatch: string,
      startHolder: (hApp: ReturnType<typeof createApp>) => Promise<H>,
      startC1: (c1App: ReturnType<typeof createApp>) => Promise<C1>,
      startC2: (c2App: ReturnType<typeof createApp>) => Promise<C2>,
    ) => {
      const reached = deferred<number>();
      const release = deferred<void>();
      const pollAbort = new AbortController();
      const c1Pids: number[] = [];
      const c2Pids: number[] = [];
      let timedOut = false;
      const hApp = createApp(wrapDbPauseAfterSql(db, holderSqlMatch, (pid) => reached.resolve(pid), release.promise));
      const c1App = createApp(wrapDbTrackWritePids(db2, (pid) => c1Pids.push(pid)));
      const c2App = createApp(wrapDbTrackWritePids(db3, (pid) => c2Pids.push(pid)));
      const watchdog = setTimeout(() => { timedOut = true; pollAbort.abort(); release.resolve(); }, 6000);
      const hP = Promise.resolve().then(() => startHolder(hApp));
      let c1P: Promise<C1> | undefined;
      let c2P: Promise<C2> | undefined;
      try {
        const holderPid = await Promise.race([
          reached.promise,
          hP.then(() => { throw new Error(`[${label}] holder exited before pause`); }),
        ]);
        c1P = Promise.resolve().then(() => startC1(c1App));
        c2P = Promise.resolve().then(() => startC2(c2App));
        await Promise.all([
          Promise.race([
            waitForSpecificBlocked(holderPid, () => c1Pids, pollAbort.signal, 4000),
            c1P.then(() => { throw new Error(`[${label}] contender1 finished before blocking on PID ${holderPid}`); }),
          ]),
          Promise.race([
            waitForSpecificBlocked(holderPid, () => c2Pids, pollAbort.signal, 4000),
            c2P.then(() => { throw new Error(`[${label}] contender2 finished before blocking on PID ${holderPid}`); }),
          ]),
        ]);
        clearTimeout(watchdog);
        pollAbort.abort();
        release.resolve();
        const [holder, c1, c2] = await Promise.all([hP, c1P, c2P]);
        assert.equal(timedOut, false, `[${label}] timed out`);
        return { holder, c1, c2 };
      } finally {
        clearTimeout(watchdog);
        pollAbort.abort();
        release.resolve();
        await Promise.allSettled([hP, ...(c1P ? [c1P] : []), ...(c2P ? [c2P] : [])]);
      }
    };

    // Order 1: attachment holds contact_hierarchy -> contact FOR KEY SHARE, while account merge & accounts-only handover both wait
    const acc3 = await newAccount('PRE1三者競合商社1', USER.aoki);
    const acc3Dst = await newAccount('PRE1三者競合統合先1', USER.aoki);
    const ct3 = await newContact(acc3, '三者競合担当1', USER.aoki);
    const tw1 = await runThreeWay(
      'P2-R3-1-attachment-first',
      'from rock.contact where id = $3',
      (hApp) => uploadContactAttachment(hApp, USER.aoki, ct3.id),
      (c1App) => callWith(c1App, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: acc3Dst, duplicateIds: [acc3] }),
      (c2App) => callWith(c2App, USER.director, 'POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER.koyanagi, resources: ['accounts'] }),
    );
    assert.equal(tw1.holder.status, 201, tw1.holder.text);
    assert.equal(tw1.c1.status, 200, tw1.c1.text);
    assert.equal(tw1.c2.status, 200, tw1.c2.text);
    assert.notEqual(tw1.c1.body?.code, 'LOCK_CONFLICT');
    assert.notEqual(tw1.c2.body?.code, 'LOCK_CONFLICT');

    // Order 2: account merge pauses after updating contact.account_id, while contact attachment & accounts-only handover both wait
    const acc4 = await newAccount('PRE1三者競合商社2', USER.aoki);
    const acc4Dst = await newAccount('PRE1三者競合統合先2', USER.aoki);
    const ct4 = await newContact(acc4, '三者競合担当2', USER.aoki);
    const tw2 = await runThreeWay(
      'P2-R3-1-account-merge-first',
      'update rock.contact set account_id =',
      (hApp) => callWith(hApp, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: acc4Dst, duplicateIds: [acc4] }),
      (c1App) => uploadContactAttachment(c1App, USER.aoki, ct4.id),
      (c2App) => callWith(c2App, USER.director, 'POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER.koyanagi, resources: ['accounts'] }),
    );
    assert.equal(tw2.holder.status, 200, tw2.holder.text);
    assert.equal(tw2.c1.status, 201, tw2.c1.text);
    assert.equal(tw2.c2.status, 200, tw2.c2.text);
    assert.notEqual(tw2.c1.body?.code, 'LOCK_CONFLICT');
    assert.notEqual(tw2.c2.body?.code, 'LOCK_CONFLICT');

    // P2-R4-1: 3-transaction contention test across different accounts
    // (account merge on A + task complete with account_id=A & deal_id=D(in B) + external contact role C(in A) on deal D)
    const accX = await newAccount('PRE1交差競合A1', USER.aoki);
    const accXDst = await newAccount('PRE1交差競合A1先', USER.aoki);
    const accY = await newAccount('PRE1交差競合B1', USER.aoki);
    const ctX = await newContact(accX, '交差担当1', USER.aoki);
    const dealY = await newDeal(accY, '交差商談1', USER.aoki);
    const taskXYRes = await call(USER.director, 'POST', '/tasks', { title: '交差タスク1', accountId: accX, dealId: dealY });
    assert.equal(taskXYRes.status, 201, taskXYRes.text);
    const dealYTok = (await call(USER.director, 'GET', `/deals/${dealY}/contacts`)).body.contactRolesToken as string;
    const twCross1 = await runThreeWay(
      'P2-R4-1-account-merge-first',
      'update rock.contact set account_id =',
      (hApp) => callWith(hApp, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: accXDst, duplicateIds: [accX] }),
      (c1App) => callWith(c1App, USER.director, 'POST', `/tasks/${taskXYRes.body.id}/complete`, { version: 1 }),
      (c2App) => callWith(c2App, USER.director, 'POST', `/deals/${dealY}/contacts`, { contactId: ctX.id, role: 'influencer', isPrimary: false, note: '', contactRolesToken: dealYTok }),
    );
    assert.equal(twCross1.holder.status, 200, twCross1.holder.text);
    assert.equal(twCross1.c2.status, 201, twCross1.c2.text);
    assert.equal(twCross1.c1.status, 409, twCross1.c1.text); // task version bumped by account merge
    assert.notEqual(twCross1.c1.body?.code, 'LOCK_CONFLICT', 'task complete must hit optimistic version conflict, not LOCK_CONFLICT');
    assert.notEqual(twCross1.c2.body?.code, 'LOCK_CONFLICT');

    // Order 2 (true 3-way chain):
    //   (3) deal contact role pauses after locking dealY2 FOR UPDATE (before ctX2 FOR KEY SHARE)
    //   (2) task complete acquires contact_hierarchy + taskXY2 FOR UPDATE, then blocks on dealY2 FOR UPDATE held by (3)
    //   (1) account merge blocks on contact_hierarchy held by (2) (cannot grab ctX2 first to form a cycle)
    const accX2 = await newAccount('PRE1交差競合A2', USER.aoki);
    const accX2Dst = await newAccount('PRE1交差競合A2先', USER.aoki);
    const accY2 = await newAccount('PRE1交差競合B2', USER.aoki);
    const ctX2 = await newContact(accX2, '交差担当2', USER.aoki);
    const dealY2 = await newDeal(accY2, '交差商談2', USER.aoki);
    const taskXY2Res = await call(USER.director, 'POST', '/tasks', { title: '交差タスク2', accountId: accX2, dealId: dealY2 });
    assert.equal(taskXY2Res.status, 201, taskXY2Res.text);
    const dealY2Tok = (await call(USER.director, 'GET', `/deals/${dealY2}/contacts`)).body.contactRolesToken as string;
    const chainReached = deferred<number>();
    const chainRelease = deferred<void>();
    const chainAbort = new AbortController();
    const c1Pids: number[] = [];
    const c2Pids: number[] = [];
    let chainTimedOut = false;
    const roleApp = createApp(wrapDbPauseAfterSql(db, 'select d.* from rock.deal d where d.id = $3', (pid) => chainReached.resolve(pid), chainRelease.promise));
    const completeApp = createApp(wrapDbTrackWritePids(db2, (pid) => c1Pids.push(pid)));
    const mergeApp = createApp(wrapDbTrackWritePids(db3, (pid) => c2Pids.push(pid)));
    const chainWatchdog = setTimeout(() => { chainTimedOut = true; chainAbort.abort(); chainRelease.resolve(); }, 6000);
    const roleP = Promise.resolve().then(() => callWith(roleApp, USER.director, 'POST', `/deals/${dealY2}/contacts`, { contactId: ctX2.id, role: 'evaluator', isPrimary: false, note: '', contactRolesToken: dealY2Tok }));
    let completeP: Promise<any> | undefined;
    let mergeP: Promise<any> | undefined;
    try {
      const rolePid = await Promise.race([
        chainReached.promise,
        roleP.then(() => { throw new Error('[P2-R4-1-chain] deal contact role exited before pause'); }),
      ]);
      completeP = Promise.resolve().then(() => callWith(completeApp, USER.director, 'POST', `/tasks/${taskXY2Res.body.id}/complete`, { version: 1 }));
      const completePid = await Promise.race([
        waitForSpecificBlocked(rolePid, () => c1Pids, chainAbort.signal, 4000),
        completeP.then(() => { throw new Error('[P2-R4-1-chain] task complete finished before blocking on dealY2'); }),
      ]);
      mergeP = Promise.resolve().then(() => callWith(mergeApp, USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: accX2Dst, duplicateIds: [accX2] }));
      await Promise.race([
        waitForSpecificBlocked(completePid, () => c2Pids, chainAbort.signal, 4000),
        mergeP.then(() => { throw new Error('[P2-R4-1-chain] account merge finished before blocking on contact_hierarchy'); }),
      ]);
      clearTimeout(chainWatchdog);
      chainAbort.abort();
      chainRelease.resolve();
      const [roleRes, completeRes, mergeRes] = await Promise.all([roleP, completeP, mergeP]);
      assert.equal(chainTimedOut, false, '[P2-R4-1-chain] timed out');
      assert.equal(roleRes.status, 201, roleRes.text);
      assert.equal(completeRes.status, 200, completeRes.text);
      assert.equal(mergeRes.status, 200, mergeRes.text);
      assert.notEqual(completeRes.body?.code, 'LOCK_CONFLICT');
      assert.notEqual(mergeRes.body?.code, 'LOCK_CONFLICT');
    } finally {
      clearTimeout(chainWatchdog);
      chainAbort.abort();
      chainRelease.resolve();
      await Promise.allSettled([roleP, ...(completeP ? [completeP] : []), ...(mergeP ? [mergeP] : [])]);
    }

    // P2-R5-1 + P2-R6-1: lockContactHierarchy sets lock_timeout=3000ms so waiting on a held hierarchy lock
    // returns 409 LOCK_CONFLICT (not 500 statement_timeout) for handover AND Public API POST /api/v1/tasks (keyless & keyed)
    const rawApiToken = `rock_pat_${TENANT}.${randomBytes(32).toString('base64url')}`;
    const apiTokenHash = createHash('sha256').update(rawApiToken).digest('hex');
    await db.write((q) => q(
      `insert into rock.api_token (tenant_id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_by)
       values ($1, $2, 'pre1-lock-test', $3, $4, $5::jsonb, now() + interval '7 days', $6)`,
      [TENANT, USER.director, apiTokenHash, rawApiToken.slice(-8), JSON.stringify(['api:write']), USER.director],
    ));
    const lockReleased = deferred<void>();
    const lockHeld = deferred<void>();
    const holderTx = db.write(async (q) => {
      await q("select pg_advisory_xact_lock(hashtext('rock.contact_hierarchy'), hashtext($1))", [TENANT]);
      lockHeld.resolve();
      await lockReleased.promise;
    });
    try {
      await lockHeld.promise;
      const app2 = createApp(db2);
      const app3 = createApp(db3);
      const callV1Task = async (targetApp: ReturnType<typeof createApp>, title: string, idemKey?: string) => {
        const res = await targetApp.request('/api/v1/tasks', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rawApiToken}`,
            ...(idemKey ? { 'Idempotency-Key': idemKey } : {}),
          },
          body: JSON.stringify({ title, contactId: ct4.id }),
        });
        const text = await res.text();
        let json: any;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
        return { status: res.status, body: json, text };
      };
      const [waitHo, waitV1Keyless, waitV1Keyed] = await Promise.all([
        callWith(app2, USER.director, 'POST', '/admin/handover', {
          fromUserId: USER.aoki,
          toUserId: USER.koyanagi,
          resources: ['accounts'],
        }),
        callV1Task(app3, 'v1キーなし競合'),
        callV1Task(app3, 'v1キーあり競合', `pre1-idem-${randomUUID()}`),
      ]);
      assert.equal(waitHo.status, 409, waitHo.text);
      assert.equal(waitHo.body?.code, 'LOCK_CONFLICT', waitHo.text);
      assert.equal(waitV1Keyless.status, 409, waitV1Keyless.text);
      assert.equal(waitV1Keyless.body?.code, 'LOCK_CONFLICT', waitV1Keyless.text);
      assert.equal(waitV1Keyed.status, 409, waitV1Keyed.text);
      assert.equal(waitV1Keyed.body?.code, 'LOCK_CONFLICT', waitV1Keyed.text);
    } finally {
      lockReleased.resolve();
      await holderTx;
    }

    // P2-R7-1: lockContactHierarchy restores previous lock_timeout after acquiring the advisory lock,
    // so keyless POST /api/v1/tasks waiting 3.3s on a contact row lock succeeds (201) instead of hitting 55P03 -> 500
    const rowLockHeld = deferred<number>();
    const rowLockRelease = deferred<void>();
    const rowAbort = new AbortController();
    const rowPids: number[] = [];
    const rowHolderTx = db.write(async (q) => {
      await q('select id from rock.contact where id = $1 for update', [ct4.id]);
      const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      rowLockHeld.resolve(pid);
      await rowLockRelease.promise;
    });
    let v1RowWaitP: Promise<any> | undefined;
    try {
      const holderPid = await rowLockHeld.promise;
      const app3Tracked = createApp(wrapDbTrackWritePids(db3, (pid) => rowPids.push(pid)));
      v1RowWaitP = Promise.resolve(app3Tracked.request('/api/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rawApiToken}` },
        body: JSON.stringify({ title: 'v1行ロック待機成功', contactId: ct4.id }),
      })).then(async (res) => ({ status: res.status, text: await res.text() }));
      await Promise.race([
        waitForSpecificBlocked(holderPid, () => rowPids, rowAbort.signal, 4000),
        v1RowWaitP.then((r) => { throw new Error(`[P2-R7-1] request finished before blocking on contact row: ${r.status} ${r.text}`); }),
      ]);
      await delay(3300);
      rowLockRelease.resolve();
      const v1RowRes = await v1RowWaitP;
      assert.equal(v1RowRes.status, 201, v1RowRes.text);
    } finally {
      rowAbort.abort();
      rowLockRelease.resolve();
      await Promise.allSettled([rowHolderTx, ...(v1RowWaitP ? [v1RowWaitP] : [])]);
    }
  } finally {
    setAttachmentStorageForTest(undefined);
    await db3.close();
  }
});

test('R-6/R-14/R-15: normal contact edits ignore/reject reports-to, invisible manager clear is silent no-op, dynamic deny hides field, and MCP get_current_user strips reports_to_contact_id', async () => {
  const acc = await newAccount('PRE1非開示商社');
  const hiddenMgr = await newContact(acc, '見えない上司', USER.koyanagi);
  const subHidden = await newContact(acc, '部下（不可視上司あり）', USER.aoki);
  const subUnset = await newContact(acc, '部下（未設定）', USER.aoki);
  const visMgr = await newContact(acc, '見える上司', USER.aoki);
  const visArchMgr = await newContact(acc, '見えるアーカイブ上司', USER.aoki);
  const subArch = await newContact(acc, '部下（アーカイブ上司）', USER.aoki);

  await call(USER.director, 'PUT', `/contacts/${subHidden.id}/reports-to`, { version: subHidden.version, reportsToContactId: hiddenMgr.id });
  await call(USER.director, 'PUT', `/contacts/${subArch.id}/reports-to`, { version: subArch.version, reportsToContactId: visArchMgr.id });
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [visArchMgr.id]));

  // Normal PATCH keeps reports_to_contact_id unchanged and rejects field if passed
  const rejectNormalPatch = await call(USER.aoki, 'PATCH', `/contacts/${subHidden.id}`, { version: 2, reportsToContactId: null });
  assert.equal(rejectNormalPatch.status, 422);
  const rejectNormalCreate = await call(USER.aoki, 'POST', '/contacts', { accountId: acc, name: '新規不可', reportsToContactId: visMgr.id });
  assert.equal(rejectNormalCreate.status, 422);
  const normalPatch = await call(USER.aoki, 'PATCH', `/contacts/${subHidden.id}`, { version: 2, title: '主任' });
  assert.equal(normalPatch.status, 200);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [subHidden.id])).reports_to_contact_id, hiddenMgr.id);

  // R-6: dedicated endpoint rejects missing version or missing reportsToContactId
  assert.equal((await call(USER.aoki, 'PUT', `/contacts/${subUnset.id}/reports-to`, { reportsToContactId: null })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', `/contacts/${subUnset.id}/reports-to`, { version: subUnset.version })).status, 422);

  // R-14: map representation matches between unset and invisible manager; archived visible manager is marked 'archived'
  const mapBefore = await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map`);
  const byId = new Map<string, any>(mapBefore.body.contacts.map((c: any) => [c.id, c]));
  assert.deepEqual(
    [byId.get(subHidden.id).reportsToContactId, byId.get(subHidden.id).reportsToStatus],
    [byId.get(subUnset.id).reportsToContactId, byId.get(subUnset.id).reportsToStatus],
  );
  assert.equal(byId.get(subArch.id).reportsToStatus, 'archived');
  assert.equal(byId.get(subArch.id).archivedManager.id, visArchMgr.id);

  // R-14: clearing invisible manager is a silent no-op (identical response, no version/updated_at/audit/event change)
  const beforeHiddenRow = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [subHidden.id]);
  const auditsBefore = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reports_to.update' and object_id = $1", [subHidden.id])).n);
  const clearHidden = await call(USER.aoki, 'PUT', `/contacts/${subHidden.id}/reports-to`, { version: Number(beforeHiddenRow.version), reportsToContactId: null });
  const clearUnset = await call(USER.aoki, 'PUT', `/contacts/${subUnset.id}/reports-to`, { version: subUnset.version, reportsToContactId: null });
  assert.equal(clearHidden.status, 200);
  assert.equal(clearUnset.status, 200);
  assert.equal(clearHidden.body.reportsToContactId, null);
  assert.equal(clearHidden.body.version, Number(beforeHiddenRow.version));
  const afterHiddenRow = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [subHidden.id]);
  assert.deepEqual(afterHiddenRow, beforeHiddenRow, 'invisible manager clear must not mutate row');
  const auditsAfter = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reports_to.update' and object_id = $1", [subHidden.id])).n);
  assert.equal(auditsAfter, auditsBefore, 'invisible manager clear must emit no audit');

  // Setting a new visible manager overwrites the invisible previous manager without emitting outbox events.
  const outboxBefore = Number((await one('select count(*)::int as n from rock.outbox_event')).n);
  const overwrite = await call(USER.aoki, 'PUT', `/contacts/${subHidden.id}/reports-to`, { version: Number(beforeHiddenRow.version), reportsToContactId: visMgr.id });
  assert.equal(overwrite.status, 200);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [subHidden.id])).reports_to_contact_id, visMgr.id);
  const outboxAfter = Number((await one('select count(*)::int as n from rock.outbox_event')).n);
  assert.equal(outboxAfter, outboxBefore, 'reports-to update must not emit outbox events');

  // R-15: /api/me exposes reports_to_contact_id ONLY in contactUpdateFields; MCP get_current_user strips it
  const meWeb = await call(USER.aoki, 'GET', '/me');
  assert.equal(meWeb.status, 200);
  assert.equal(meWeb.body.contactCreateFields.includes('reports_to_contact_id'), false);
  assert.equal(meWeb.body.contactUpdateFields.includes('reports_to_contact_id'), true);

  const tokRes = await call(USER.director, 'POST', '/tokens', { name: 'pre1-mcp', userId: USER.aoki });
  assert.equal(tokRes.status, 201, tokRes.text);
  const mcpRes = await app.request('/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokRes.body.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_current_user', arguments: {} } }),
  });
  const mcpJson = await mcpRes.json() as any;
  const mcpMe = JSON.parse(mcpJson.result.content[0].text);
  assert.equal(mcpMe.contactCreateFields.includes('reports_to_contact_id'), false);
  assert.equal(mcpMe.contactUpdateFields.includes('reports_to_contact_id'), false);

  // R-15: standard contact GET, list, account detail, search, CSV export never leak reports_to_contact_id
  const cGet = await call(USER.aoki, 'GET', `/contacts/${subHidden.id}`);
  assert.equal('reports_to_contact_id' in cGet.body, false);
  assert.equal('reportsToContactId' in cGet.body, false);
  const accGet = await call(USER.aoki, 'GET', `/accounts/${acc}`);
  assert.equal(accGet.text.includes('reports_to_contact_id'), false);
  assert.equal(accGet.text.includes('reportsToContactId'), false);
  const searchRes = await call(USER.aoki, 'GET', '/search?q=PRE1');
  assert.equal(searchRes.text.includes('reports_to_contact_id'), false);
  const csvRes = await call(USER.director, 'GET', '/exports/contacts');
  assert.equal(csvRes.status, 200, csvRes.text);
  assert.equal(csvRes.text.includes('reports_to_contact_id'), false);
  const csvEnhRes = await call(USER.director, 'GET', '/exports/contacts/enhanced');
  assert.equal(csvEnhRes.status, 200, csvEnhRes.text);
  assert.equal(csvEnhRes.text.includes('reports_to_contact_id'), false);
  const viewRes = await call(USER.aoki, 'POST', '/views/query', { objectType: 'contact', page: 1, pageSize: 50 });
  assert.equal(viewRes.status, 200, viewRes.text);
  assert.equal(viewRes.text.includes('reports_to_contact_id'), false);
  assert.equal(viewRes.text.includes('reportsToContactId'), false);
  const xlsxRes = await app.request('/api/export/xlsx?entity=contacts', {
    method: 'GET',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(xlsxRes.status, 200);
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await xlsxRes.arrayBuffer()) as any);
  const xlsxTexts: string[] = [];
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => xlsxTexts.push(String(cell.value ?? '')))));
  const xlsxJoined = xlsxTexts.join('\n');
  assert.equal(xlsxJoined.includes('reports_to_contact_id'), false);
  assert.equal(xlsxJoined.includes('reportsToContactId'), false);
  const auditCsvRes = await call(USER.director, 'GET', '/audit/export');
  assert.equal(auditCsvRes.status, 200, auditCsvRes.text);
  const reportsToAuditLines = auditCsvRes.text.split('\n').filter((line: string) => line.includes('contact.reports_to.update'));
  assert.ok(reportsToAuditLines.length >= 1, 'expected contact.reports_to.update rows in audit CSV');
  for (const line of reportsToAuditLines) {
    assert.equal(line.includes(visMgr.id), false, 'audit CSV row must never leak new manager ID');
    assert.equal(line.includes(hiddenMgr.id), false, 'audit CSV row must never leak old invisible manager ID');
  }

  // R-6: dynamic deny on rep hides reports_to_contact_id from both read and update
  const polRev1 = Number((await call(USER.director, 'GET', '/admin/access-policy')).body.policyRevision);
  const pol = await call(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: polRev1,
    overrides: { rep: { denyFields: { Contact: ['reports_to_contact_id'] } } },
  });
  assert.equal(pol.status, 200, pol.text);
  try {
    const repMap = await call(USER.aoki, 'GET', `/accounts/${acc}/relation-map`);
    assert.equal(repMap.body.canReadReportsTo, false);
    assert.equal(repMap.body.canEditReportsTo, false);
    assert.equal('reportsToContactId' in repMap.body.contacts[0], false);
    const repPut = await call(USER.aoki, 'PUT', `/contacts/${subUnset.id}/reports-to`, { version: subUnset.version, reportsToContactId: visMgr.id });
    assert.deepEqual([repPut.status, repPut.body.code], [422, 'FIELD_NOT_ALLOWED']);
  } finally {
    const curRev = Number((await call(USER.director, 'GET', '/admin/access-policy')).body.policyRevision);
    const resetRes = await call(USER.director, 'POST', '/admin/access-policy/reset', { expectedRevision: curRev });
    assert.equal(resetRes.status, 200, resetRes.text);
  }
});

test('R-7/R-8/R-9/R-10: contact merge hierarchy 3 examples, cycle/depth identical error, subordinate version bump with unchanged updated_at, manager without reports_to perm, and account merge FK', async () => {
  const acc = await newAccount('PRE1統合商社');
  const accDst = await newAccount('PRE1統合先商社');

  // Example 1: A->B->C, D->B, merge B into A => A->C, D->A (D.updated_at unchanged, D.version + 1)
  const a1 = await newContact(acc, 'A1');
  const b1 = await newContact(acc, 'B1');
  const c1 = await newContact(acc, 'C1');
  const d1 = await newContact(acc, 'D1');
  await call(USER.director, 'PUT', `/contacts/${b1.id}/reports-to`, { version: b1.version, reportsToContactId: c1.id });
  await call(USER.director, 'PUT', `/contacts/${a1.id}/reports-to`, { version: a1.version, reportsToContactId: b1.id });
  await call(USER.director, 'PUT', `/contacts/${d1.id}/reports-to`, { version: d1.version, reportsToContactId: b1.id });
  const d1Before = await one('select version, updated_at::text as updated_at from rock.contact where id = $1', [d1.id]);

  const m1 = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: a1.id, duplicateIds: [b1.id] });
  assert.equal(m1.status, 200, m1.text);
  assert.equal('reportsTo' in m1.body.counts, false);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [a1.id])).reports_to_contact_id, c1.id);
  const d1After = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [d1.id]);
  assert.equal(d1After.reports_to_contact_id, a1.id);
  assert.equal(Number(d1After.version), Number(d1Before.version) + 1);
  assert.equal(d1After.updated_at, d1Before.updated_at, 'subordinate updated_at must stay unchanged');
  // R-8: stale version update on reparented subordinate rejected with 409
  assert.equal((await call(USER.director, 'PATCH', `/contacts/${d1.id}`, { version: Number(d1Before.version), title: '古い版' })).status, 409);

  // Example 2: A->B->C->D, E->C, merge B,C into A => A->D, E->A
  const a2 = await newContact(acc, 'A2');
  const b2 = await newContact(acc, 'B2');
  const c2 = await newContact(acc, 'C2');
  const d2 = await newContact(acc, 'D2');
  const e2 = await newContact(acc, 'E2');
  await call(USER.director, 'PUT', `/contacts/${c2.id}/reports-to`, { version: c2.version, reportsToContactId: d2.id });
  await call(USER.director, 'PUT', `/contacts/${b2.id}/reports-to`, { version: b2.version, reportsToContactId: c2.id });
  await call(USER.director, 'PUT', `/contacts/${a2.id}/reports-to`, { version: a2.version, reportsToContactId: b2.id });
  await call(USER.director, 'PUT', `/contacts/${e2.id}/reports-to`, { version: e2.version, reportsToContactId: c2.id });
  const m2 = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: a2.id, duplicateIds: [b2.id, c2.id] });
  assert.equal(m2.status, 200, m2.text);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [a2.id])).reports_to_contact_id, d2.id);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [e2.id])).reports_to_contact_id, a2.id);

  // Example 3: A->X->B, merge B into A => cycle rejected with CONTACT_MERGE_HIERARCHY
  const a3 = await newContact(acc, 'A3');
  const x3 = await newContact(acc, 'X3');
  const b3 = await newContact(acc, 'B3');
  await call(USER.director, 'PUT', `/contacts/${x3.id}/reports-to`, { version: x3.version, reportsToContactId: b3.id });
  await call(USER.director, 'PUT', `/contacts/${a3.id}/reports-to`, { version: a3.version, reportsToContactId: x3.id });
  const m3AuditsBefore = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge'")).n);
  const m3 = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: a3.id, duplicateIds: [b3.id] });
  assert.equal(m3.status, 422);
  assert.equal(m3.body.code, 'CONTACT_MERGE_HIERARCHY');
  assert.equal((await one('select archived_at from rock.contact where id = $1', [b3.id])).archived_at, null);
  const m3AuditsAfter = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge'")).n);

  // Depth > 20 on contact merge:
  // Chain A: upper[0..9] (depth 10) <- primary (depth 11)
  // Chain B: lower[0] (root) <- lower[1..10] (chain of 10 below lower[0], valid depth 11)
  // Merging lower[0] into primary reparents lower[1] -> primary (depth 12) ... lower[10] (depth 21 > 20) -> rejected!
  const upper: Array<{ id: string; version: number }> = [];
  for (let i = 0; i < 10; i += 1) upper.push(await newContact(acc, `上${i}`));
  for (let i = 1; i < upper.length; i += 1) {
    const r = await call(USER.director, 'PUT', `/contacts/${upper[i].id}/reports-to`, { version: upper[i].version, reportsToContactId: upper[i - 1].id });
    assert.equal(r.status, 200, r.text);
  }
  const depthPrimary = await newContact(acc, '深統合先');
  const setDP = await call(USER.director, 'PUT', `/contacts/${depthPrimary.id}/reports-to`, { version: depthPrimary.version, reportsToContactId: upper[9].id });
  assert.equal(setDP.status, 200, setDP.text);
  const lower: Array<{ id: string; version: number }> = [];
  for (let i = 0; i < 11; i += 1) lower.push(await newContact(acc, `下${i}`));
  for (let i = 1; i < lower.length; i += 1) {
    const r = await call(USER.director, 'PUT', `/contacts/${lower[i].id}/reports-to`, { version: lower[i].version, reportsToContactId: lower[i - 1].id });
    assert.equal(r.status, 200, r.text);
  }
  const mDepthAuditsBefore = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge'")).n);
  const mDepth = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: depthPrimary.id, duplicateIds: [lower[0].id] });
  assert.equal(mDepth.status, 422, mDepth.text);
  const mDepthAuditsAfter = Number((await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge'")).n);
  assert.deepEqual(stripErrorId(mDepth.body), stripErrorId(m3.body), 'depth > 20 merge must match cycle merge response');
  assert.equal(mDepthAuditsAfter - mDepthAuditsBefore, m3AuditsAfter - m3AuditsBefore, 'depth > 20 and cycle merge must emit identical audit count');
  assert.equal((await one('select archived_at from rock.contact where id = $1', [lower[0].id])).archived_at, null);

  // R-9: manager denied reports_to_contact_id can still merge contacts and reparent invisible subordinates
  const hiddenSub = await newContact(acc, '不可視部下', USER.koyanagi);
  const pMgr = await newContact(acc, '統合先M', USER.aoki);
  const dMgr = await newContact(acc, '統合元M', USER.aoki);
  await call(USER.director, 'PUT', `/contacts/${hiddenSub.id}/reports-to`, { version: hiddenSub.version, reportsToContactId: dMgr.id });
  const polRev2 = Number((await call(USER.director, 'GET', '/admin/access-policy')).body.policyRevision);
  const setMgrPol = await call(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: polRev2,
    overrides: { manager: { denyFields: { Contact: ['reports_to_contact_id'] } } },
  });
  assert.equal(setMgrPol.status, 200, setMgrPol.text);
  try {
    const mMgr = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: pMgr.id, duplicateIds: [dMgr.id] });
    assert.equal(mMgr.status, 200, mMgr.text);
    assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [hiddenSub.id])).reports_to_contact_id, pMgr.id);
    assert.equal(JSON.stringify(mMgr.body).includes(hiddenSub.id), false);
  } finally {
    const curRev = Number((await call(USER.director, 'GET', '/admin/access-policy')).body.policyRevision);
    const resetRes = await call(USER.director, 'POST', '/admin/access-policy/reset', { expectedRevision: curRev });
    assert.equal(resetRes.status, 200, resetRes.text);
  }

  // R-10: account merge moves active + archived contacts together preserving composite FK
  const archBoss = await newContact(acc, '統合アーカイブ上司');
  const activeSub = await newContact(acc, '統合部下');
  await call(USER.director, 'PUT', `/contacts/${activeSub.id}/reports-to`, { version: activeSub.version, reportsToContactId: archBoss.id });
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [archBoss.id]));
  const accMerge = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: accDst, duplicateIds: [acc] });
  assert.equal(accMerge.status, 200, accMerge.text);
  assert.equal((await one('select account_id from rock.contact where id = $1', [archBoss.id])).account_id, accDst);
  assert.equal((await one('select account_id, reports_to_contact_id from rock.contact where id = $1', [activeSub.id])).account_id, accDst);
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [activeSub.id])).reports_to_contact_id, archBoss.id);
});

test('R-11 (reports_to): retention anonymization clears manager & subordinate links without changing subordinate updated_at; inspect/reanonymize CLI detects and clears legacy reports_to', async () => {
  const acc = await newAccount('PRE1匿名階層商社');
  const boss = await newContact(acc, '保持匿名上司');
  const oldTarget = await newContact(acc, '保持匿名対象');
  const sub = await newContact(acc, '保持匿名部下');

  await call(USER.director, 'PUT', `/contacts/${oldTarget.id}/reports-to`, { version: oldTarget.version, reportsToContactId: boss.id });
  await call(USER.director, 'PUT', `/contacts/${sub.id}/reports-to`, { version: sub.version, reportsToContactId: oldTarget.id });
  await db.write((q) => q("update rock.contact set updated_at = now() - interval '1300 days' where id = $1", [oldTarget.id]));
  const subBefore = await one('select version, updated_at::text as updated_at from rock.contact where id = $1', [sub.id]);

  const pre = (await call(USER.director, 'GET', '/retention')).body;
  const run = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts'],
    confirmedKinds: ['contacts'],
    confirmedPolicy: pre.policy,
    confirmedContacts: pre.preview.contacts,
  });
  assert.equal(run.status, 200, run.text);
  const oldAfter = await one('select anonymized_at, reports_to_contact_id from rock.contact where id = $1', [oldTarget.id]);
  assert.ok(oldAfter.anonymized_at);
  assert.equal(oldAfter.reports_to_contact_id, null);
  const subAfter = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [sub.id]);
  assert.equal(subAfter.reports_to_contact_id, null);
  assert.equal(Number(subAfter.version), Number(subBefore.version) + 1);
  assert.equal(subAfter.updated_at, subBefore.updated_at);

  // Inspect & reanonymize CLI detects and clears a legacy anonymized contact with non-null reports_to_contact_id
  const constraintDef = (await one(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
  )).def as string;
  const legacyId = randomUUID().toLowerCase();
  try {
    await db.write(async (q) => {
      await q('alter table rock.contact drop constraint contact_anonymized_invariants');
      await q(
        "insert into rock.contact (id, tenant_id, account_id, owner_id, name, reports_to_contact_id, anonymized_at) values ($1, $2, $3, $4, '匿名化済み担当者', $5, now())",
        [legacyId, TENANT, acc, USER.aoki, boss.id],
      );
      await q(`alter table rock.contact add constraint contact_anonymized_invariants ${constraintDef} not valid`);
    });
    const insp = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
    assert.equal(insp.tenants[0].contacts.some((c) => c.id === legacyId && c.kinds.includes('reports_to')), true);
    const rean = await runContactReanonymize(db.app!, CFG, {
      tenantId: TENANT.toLowerCase(),
      actorId: USER.director.toLowerCase(),
      approvalId: 'APR-PRE1-001',
      expectedHost: CFG.host,
      expectedPort: CFG.port,
      expectedDb: CFG.database,
      fingerprint: insp.tenants[0].fingerprint,
      reason: 'post_incident_remediation',
      apply: true,
    }, SYNTHETIC_ENV);
    assert.equal(rean.ok, true, JSON.stringify(rean));
    assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [legacyId])).reports_to_contact_id, null);
  } finally {
    await db.write(async (q) => {
      await q('update rock.contact set reports_to_contact_id = null where id = $1', [legacyId]);
      await q('alter table rock.contact validate constraint contact_anonymized_invariants');
    });
  }

  // P1-1 + P1-2: CLEAN anonymized manager referenced by active + archived subordinates is detected, fingerprinted, verified, and cleared
  const cleanAnonId = randomUUID().toLowerCase();
  const activeSub = await newContact(acc, 'クリーン匿名部下（有効）');
  const archSub = await newContact(acc, 'クリーン匿名部下（アーカイブ）');
  const extraSub = await newContact(acc, '追加部下');
  await db.write(async (q) => {
    await q(
      "insert into rock.contact (id, tenant_id, account_id, owner_id, name, anonymized_at) values ($1, $2, $3, $4, '匿名化済み担当者', now())",
      [cleanAnonId, TENANT, acc, USER.aoki],
    );
    await q('update rock.contact set reports_to_contact_id = $2 where id = $1', [activeSub.id, cleanAnonId]);
    await q('update rock.contact set reports_to_contact_id = $2, archived_at = now() where id = $1', [archSub.id, cleanAnonId]);
  });
  const activeSubBefore = await one('select version, updated_at::text as updated_at from rock.contact where id = $1', [activeSub.id]);
  const archSubBefore = await one('select version, updated_at::text as updated_at from rock.contact where id = $1', [archSub.id]);

  const subInsp = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  assert.equal(subInsp.tenants[0].counts.contactReinputs, 0, 'clean anonymized manager itself has no reinput');
  assert.equal(subInsp.tenants[0].counts.dirtySubordinates, 2, 'must detect both active and archived subordinates');
  const fpSub1 = subInsp.tenants[0].fingerprint;

  // Adding a subordinate changes fingerprint and causes FINGERPRINT_MISMATCH
  await db.write((q) => q('update rock.contact set reports_to_contact_id = $2 where id = $1', [extraSub.id, cleanAnonId]));
  const mismatchSub = await runContactReanonymize(db.app!, CFG, {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRE1-SUB-1',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: fpSub1,
    reason: 'post_incident_remediation',
    apply: true,
  }, SYNTHETIC_ENV);
  assert.equal(mismatchSub.ok, false);
  assert.equal(mismatchSub.errorCode, 'FINGERPRINT_MISMATCH');
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [activeSub.id])).reports_to_contact_id, cleanAnonId);

  // Restore to 2 subordinates and verify subordinate CHANGE_SET_MISMATCH rolls back
  await db.write((q) => q('update rock.contact set reports_to_contact_id = null where id = $1', [extraSub.id]));
  const subInsp2 = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  const unexpectedSubId = randomUUID().toLowerCase();
  const extraSubDb = {
    ...db.app!,
    write: (fn: (q: any) => Promise<any>) => db.app!.write((q) => fn(async (sql: string, params?: any[]) => {
      const res = await q(sql, params);
      if (sql.includes('update rock.contact sub') && sql.includes('returning sub.id')) {
        return { ...res, rows: [...res.rows, { id: unexpectedSubId }], rowCount: res.rows.length + 1 };
      }
      return res;
    })),
  };
  const changeSetFail = await runContactReanonymize(extraSubDb, CFG, {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRE1-SUB-2',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: subInsp2.tenants[0].fingerprint,
    reason: 'post_incident_remediation',
    apply: true,
  }, SYNTHETIC_ENV);
  assert.equal(changeSetFail.ok, false);
  assert.equal(changeSetFail.errorCode, 'CHANGE_SET_MISMATCH');
  assert.equal((await one('select reports_to_contact_id from rock.contact where id = $1', [activeSub.id])).reports_to_contact_id, cleanAnonId);

  // Valid apply clears both active & archived subordinates while keeping updated_at unchanged and bumping version
  const subApply = await runContactReanonymize(db.app!, CFG, {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRE1-SUB-3',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: subInsp2.tenants[0].fingerprint,
    reason: 'post_incident_remediation',
    apply: true,
  }, SYNTHETIC_ENV);
  assert.equal(subApply.ok, true, JSON.stringify(subApply));
  assert.equal(subApply.counts.dirtySubordinates, 2, 'apply result counts must report dirtySubordinates');
  const subDryRun = await runContactReanonymize(db.app!, CFG, {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRE1-SUB-DRY',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: (await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT })).tenants[0].fingerprint,
    reason: 'post_incident_remediation',
    apply: false,
  }, SYNTHETIC_ENV);
  assert.equal(subDryRun.counts.dirtySubordinates, 0, 'dry-run result counts must include dirtySubordinates');
  const activeSubAfter = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [activeSub.id]);
  const archSubAfter = await one('select version, updated_at::text as updated_at, reports_to_contact_id from rock.contact where id = $1', [archSub.id]);
  assert.equal(activeSubAfter.reports_to_contact_id, null);
  assert.equal(Number(activeSubAfter.version), Number(activeSubBefore.version) + 1);
  assert.equal(activeSubAfter.updated_at, activeSubBefore.updated_at);
  assert.equal(archSubAfter.reports_to_contact_id, null);
  assert.equal(Number(archSubAfter.version), Number(archSubBefore.version) + 1);
  assert.equal(archSubAfter.updated_at, archSubBefore.updated_at);
  const cleanAfter = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  assert.equal(cleanAfter.tenants[0].counts.dirtySubordinates, 0);
  assert.equal(cleanAfter.tenants[0].counts.contacts, 0);

  // P3-R4-2: merge-orphan-inspect-cli distinguishes normal archived manager from merged manager in reports_to_contact_id
  const accOrph = await newAccount('PRE1点検CLI商社');
  const primaryCt = await newContact(accOrph, '統合先担当');
  const mergedCt = await newContact(accOrph, '統合済み担当');
  const normalArchBoss = await newContact(accOrph, '通常アーカイブ上司');
  const subCt = await newContact(accOrph, '検査対象部下');
  const mOrph = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: primaryCt.id, duplicateIds: [mergedCt.id] });
  assert.equal(mOrph.status, 200, mOrph.text);
  const setNormArch = await call(USER.director, 'PUT', `/contacts/${subCt.id}/reports-to`, { version: subCt.version, reportsToContactId: normalArchBoss.id });
  assert.equal(setNormArch.status, 200, setNormArch.text);
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [normalArchBoss.id]));
  const snapNormal = await inspectMergeOrphans(db.app!, CFG, { tenantIdsOverride: [TENANT] });
  assert.equal(isValidOrphanSnapshot(snapNormal), true, 'snapshot must be valid with normal archived reports_to');
  const subLower = subCt.id.toLowerCase();
  assert.equal(
    snapNormal.orphanRefKeys.some((k) => k.includes(`|contact|${subLower}|reports_to_contact_id|`)),
    false,
    'normal archived manager must not be flagged as merge orphan',
  );
  try {
    await db.write((q) => q('update rock.contact set reports_to_contact_id = $2 where id = $1', [subCt.id, mergedCt.id]));
    const snapOrphan = await inspectMergeOrphans(db.app!, CFG, { tenantIdsOverride: [TENANT] });
    assert.equal(isValidOrphanSnapshot(snapOrphan), true, 'snapshot must validate contact reports_to_contact_id orphan keys');
    const expectedKey = `${TENANT.toLowerCase()}|contact|${subLower}|reports_to_contact_id|${mergedCt.id.toLowerCase()}`;
    assert.equal(snapOrphan.orphanRefKeys.includes(expectedKey), true, `expected orphan key ${expectedKey}`);
  } finally {
    await db.write((q) => q('update rock.contact set reports_to_contact_id = null where id = $1', [subCt.id]));
  }
});
