import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, type Db, type Q } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { inspectAnonymizedContacts } from '../src/contact-anonymize-inspect-cli.ts';
import { runContactReanonymize } from '../src/contact-reanonymize-cli.ts';

const DB = 'rock_mvp_test_prc_concurrency';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let db2: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

const SYNTHETIC_ENV: Record<string, string> = {
  ROCK_DB: DB,
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'test-po',
  ROCK_SYNTHETIC_ONLY_PURPOSE: 'prc-concurrency-test',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2030-12-31T23:59:59+09:00',
};
const CFG = { host: '127.0.0.1', port: 55440, database: DB };

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  db2 = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db2.close();
  await db.close();
});

type HttpResult = { status: number; body: any; text: string };

async function callWith(
  targetApp: ReturnType<typeof createApp>,
  user: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const res = await targetApp.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

const call = (user: string, method: string, path: string, body?: unknown) => callWith(app, user, method, path, body);

const one = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows[0];
const idOf = async (sql: string, p: unknown[] = []) => (await db.write((q) => q(sql, p))).rows[0].id as string;

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  if (signal?.aborted) { res(); return; }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    res();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    res();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
});
const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

/** Polls pg_stat_activity until one of the exact contender PIDs is blocked by `holderPid`, or stops when `signal` aborts. */
async function waitForSpecificBlocked(
  holderPid: number,
  getContenderPids: () => number[],
  signal: AbortSignal,
  timeoutMs = 4000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error(`polling aborted while waiting for PID ${holderPid}`);
    const pids = getContenderPids().filter((p) => p !== holderPid);
    if (pids.length > 0) {
      const r = await one(
        `select pid::int as pid
           from pg_stat_activity
          where datname = current_database()
            and pid = any($2::int[])
            and $1 = any(pg_blocking_pids(pid))
          limit 1`,
        [holderPid, pids],
      );
      if (signal.aborted) throw new Error(`polling aborted while waiting for PID ${holderPid}`);
      if (r?.pid) return Number(r.pid);
    }
    await delay(15, signal);
  }
  throw new Error(
    `timed out waiting for contender PID(s) [${getContenderPids().join(',')}] to be blocked by PID ${holderPid}`,
  );
}

/** Wraps a Db so the first write transaction executing `sqlMatch` records its PID and pauses on `gate`. */
function wrapDbPauseAfterSql(
  base: Db,
  sqlMatch: string,
  onReached: (pid: number) => void,
  gate: Promise<void>,
): Db {
  let paused = false;
  const wrapCore = (core: NonNullable<Db['app']>): NonNullable<Db['app']> => ({
    read: core.read.bind(core),
    close: core.close.bind(core),
    write: <T>(fn: (q: Q) => Promise<T>): Promise<T> => core.write((q: Q) => fn(async (sql, params) => {
      const r = await q(sql, params);
      if (!paused && sql.includes(sqlMatch)) {
        paused = true;
        const txPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
        onReached(txPid);
        await gate;
      }
      return r;
    })),
  });
  return { ...wrapCore(base), app: base.app ? wrapCore(base.app) : undefined };
}

/** Wraps a Db so every write transaction immediately records its backend PID before running SQL. */
function wrapDbTrackWritePids(
  base: Db,
  onPid: (pid: number) => void,
): Db {
  const wrapCore = (core: NonNullable<Db['app']>): NonNullable<Db['app']> => ({
    read: core.read.bind(core),
    close: core.close.bind(core),
    write: <T>(fn: (q: Q) => Promise<T>): Promise<T> => core.write(async (q: Q) => {
      const txPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      onPid(txPid);
      return fn(q);
    }),
  });
  return { ...wrapCore(base), app: base.app ? wrapCore(base.app) : undefined };
}

type ContentionResult<H, C> = {
  holder: H;
  contender: C;
  holderPid: number;
  contenderPid: number;
  blockedVerified: boolean;
};

/**
 * Runs two real handlers (or Db consumers) on two independent DB handles (`db` and `db2`),
 * pauses the holder right after `holderSqlMatch`, verifies via pg_blocking_pids that the exact
 * contender PID is blocked by `holderPid`, releases the gate, and guarantees cleanup on every error/timeout path.
 */
async function runRealContention<H, C>(
  label: string,
  holderSqlMatch: string,
  startHolder: (holderApp: ReturnType<typeof createApp>) => Promise<H>,
  startContender: (contenderApp: ReturnType<typeof createApp>) => Promise<C>,
  timeoutMs = 5000,
): Promise<ContentionResult<H, C>> {
  const reached = deferred<number>();
  const release = deferred<void>();
  const pollAbort = new AbortController();
  const contenderPids: number[] = [];
  let timedOut = false;

  const holderDb = wrapDbPauseAfterSql(db, holderSqlMatch, (pid) => reached.resolve(pid), release.promise);
  const contenderDb = wrapDbTrackWritePids(db2, (pid) => contenderPids.push(pid));
  const holderApp = createApp(holderDb);
  const contenderApp = createApp(contenderDb);

  const watchdog = setTimeout(() => {
    timedOut = true;
    pollAbort.abort();
    release.resolve();
  }, timeoutMs);

  const holderP = Promise.resolve().then(() => startHolder(holderApp));
  let contenderP: Promise<C> | undefined;
  let pollP: Promise<number> | undefined;
  let holderPid = 0;
  let contenderPid = 0;
  try {
    holderPid = await Promise.race([
      reached.promise,
      holderP.then(() => { throw new Error(`[${label}] holder finished before pausing on "${holderSqlMatch}"`); }),
    ]);
    contenderP = Promise.resolve().then(() => startContender(contenderApp));
    pollP = waitForSpecificBlocked(holderPid, () => contenderPids, pollAbort.signal, Math.min(4000, timeoutMs - 500));
    contenderPid = await Promise.race([
      pollP,
      contenderP.then(() => { throw new Error(`[${label}] contender finished before blocking on holder PID ${holderPid}`); }),
    ]);
    assert.notEqual(contenderPid, holderPid, `[${label}] holder and contender must use distinct backend PIDs`);
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    const [holder, contender] = await Promise.all([holderP, contenderP]);
    assert.equal(timedOut, false, `[${label}] contention timed out`);
    return {
      holder,
      contender,
      holderPid,
      contenderPid,
      blockedVerified: true,
    };
  } finally {
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    await Promise.allSettled([holderP, ...(contenderP ? [contenderP] : []), ...(pollP ? [pollP] : [])]);
  }
}

/**
 * Holds a lock on `db2` via `acquireOnDb2`, starts `startContender` with a PID-tracked wrapper on `db`,
 * verifies via pg_blocking_pids that the exact contender PID is blocked by `holderPid`, optionally runs
 * `beforeRelease` on `db2`, then releases. Detects early holder exit/error, watchdog timeout, and settles all promises.
 */
async function runWithLockWait<T>(
  label: string,
  acquireOnDb2: (q: Q) => Promise<unknown>,
  startContender: (trackedDb: Db) => Promise<T>,
  beforeRelease?: (q: Q) => Promise<unknown>,
  timeoutMs = 5000,
): Promise<T> {
  const held = deferred<number>();
  const release = deferred<void>();
  const pollAbort = new AbortController();
  const contenderPids: number[] = [];
  let timedOut = false;

  const trackedDb = wrapDbTrackWritePids(db, (pid) => contenderPids.push(pid));
  const watchdog = setTimeout(() => {
    timedOut = true;
    pollAbort.abort();
    release.resolve();
  }, timeoutMs);

  const holderTx = db2.write(async (q) => {
    const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
    await acquireOnDb2(q);
    held.resolve(pid);
    await release.promise;
    if (beforeRelease) await beforeRelease(q);
  });

  let contenderP: Promise<T> | undefined;
  let pollP: Promise<number> | undefined;
  try {
    const holderPid = await Promise.race([
      held.promise,
      holderTx.then(() => { throw new Error(`[${label}] holder exited before acquiring lock`); }),
    ]);
    contenderP = Promise.resolve().then(() => startContender(trackedDb));
    pollP = waitForSpecificBlocked(holderPid, () => contenderPids, pollAbort.signal, Math.min(4000, timeoutMs - 500));
    const contenderPid = await Promise.race([
      pollP,
      contenderP.then(() => { throw new Error(`[${label}] contender finished before blocking on holder PID ${holderPid}`); }),
    ]);
    assert.notEqual(contenderPid, holderPid, `[${label}] holder and contender must use distinct backend PIDs`);
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    const [, contender] = await Promise.all([holderTx, contenderP]);
    assert.equal(timedOut, false, `[${label}] lock-wait timed out`);
    return contender;
  } finally {
    clearTimeout(watchdog);
    pollAbort.abort();
    release.resolve();
    await Promise.allSettled([holderTx, ...(contenderP ? [contenderP] : []), ...(pollP ? [pollP] : [])]);
  }
}

async function newAccount(name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/accounts', { name, ownerId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function newOldContact(accountId: string, name: string, ownerId = USER.aoki): Promise<string> {
  return idOf(
    `insert into rock.contact (tenant_id, account_id, owner_id, name, title, department, email, phone, updated_at, created_at)
     values ($1, $2, $3, $4, '課長', '営業', $5, '03-1111-2222', now() - interval '1300 days', now() - interval '1300 days')
     returning id`,
    [TENANT, accountId, ownerId, name, `${randomUUID()}@example.test`],
  );
}

async function newOldWonDeal(accountId: string, name: string, ownerId: string, primaryContactId: string | null): Promise<string> {
  return idOf(
    `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, stage_since, created_at, updated_at)
     values ($1, $2, $3, $4, 'won', 100000, '2024-01-01', $5, now() - interval '1200 days', now() - interval '1300 days', now() - interval '1200 days')
     returning id`,
    [TENANT, accountId, ownerId, name, primaryContactId],
  );
}

async function getRetention() {
  const r = await call(USER.director, 'GET', '/retention');
  assert.equal(r.status, 200);
  return r.body as {
    policy: { leadArchiveDays: number; contactAnonymizeDays: number; dealArchiveDays: number; syncedActivityPurgeDays: number };
    preview: { leads: number; contacts: number; contactsWithDeals: number; deals: number; syncedActivities: number };
  };
}

function retentionBody(pre: Awaited<ReturnType<typeof getRetention>>) {
  return {
    confirm: true,
    kinds: ['contacts'],
    confirmedKinds: ['contacts'],
    confirmedPolicy: pre.policy,
    confirmedContacts: pre.preview.contacts,
  };
}

async function anonymizeDirectly(contactId: string): Promise<string> {
  const row = (await db.write((q) => q(
    `update rock.contact
        set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '',
            custom = '{}'::jsonb, is_primary = false, anonymized_at = now(), updated_at = now(), version = version + 1
      where id = $1
      returning anonymized_at::text as anonymized_at_text`,
    [contactId],
  ))).rows[0];
  return String(row.anonymized_at_text);
}

async function addRole(dealId: string, contactId: string, note: string, isPrimary = false): Promise<string> {
  const tok = (await call(USER.director, 'GET', `/deals/${dealId}/contacts`)).body.contactRolesToken as string;
  const r = await call(USER.director, 'POST', `/deals/${dealId}/contacts`, {
    contactId, role: 'evaluator', isPrimary, note, contactRolesToken: tok,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.contactRolesToken;
}

test('6.1/6.3/6.4 gaps: handover & account merge preserve exact anonymized_at, archived primary stage change persists, deals-only preview, and confirmedKinds subset/superset', async () => {
  const accSrc = await newAccount('PRCG統合元商社', USER.aoki);
  const accDst = await newAccount('PRCG統合先商社', USER.aoki);
  const anon = await newOldContact(accSrc, 'PRCG匿名移動対象', USER.aoki);
  const anonAtExact = await anonymizeDirectly(anon);

  // Handover allows moving anonymized contacts and keeps anonymized_at strictly unchanged
  const ho = await call(USER.director, 'POST', '/admin/handover', {
    fromUserId: USER.aoki,
    toUserId: USER.koyanagi,
    resources: ['contacts'],
  });
  assert.equal(ho.status, 200, JSON.stringify(ho.body));
  const afterHo = await one('select owner_id, anonymized_at::text as anonymized_at_text from rock.contact where id = $1', [anon]);
  assert.equal(afterHo.owner_id, USER.koyanagi);
  assert.equal(afterHo.anonymized_at_text, anonAtExact, 'handover must preserve exact anonymized_at');

  // Account merge moves anonymized contact to primary account and keeps anonymized_at strictly unchanged
  const merge = await call(USER.director, 'POST', '/duplicates/merge', {
    entity: 'account',
    primaryId: accDst,
    duplicateIds: [accSrc],
  });
  assert.equal(merge.status, 200, JSON.stringify(merge.body));
  const afterMerge = await one('select account_id, anonymized_at::text as anonymized_at_text from rock.contact where id = $1', [anon]);
  assert.equal(afterMerge.account_id, accDst);
  assert.equal(afterMerge.anonymized_at_text, anonAtExact, 'account merge must preserve exact anonymized_at');

  // Archived primary contact allows stage changes (won -> lost -> proposal) and persists final DB state
  const archPrimary = await newOldContact(accDst, 'PRCGアーカイブ主担当', USER.aoki);
  const dealArch = await newOldWonDeal(accDst, 'PRCGアーカイブ主商談', USER.aoki, archPrimary);
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [archPrimary]));
  const d1 = await call(USER.aoki, 'PATCH', `/deals/${dealArch}`, { version: 1, stage: 'lost', lostReason: 'テスト' });
  assert.equal(d1.status, 200, JSON.stringify(d1.body));
  const afterD1 = await one('select stage, lost_reason, primary_contact_id, version from rock.deal where id = $1', [dealArch]);
  assert.deepEqual(
    [afterD1.stage, afterD1.lost_reason, afterD1.primary_contact_id, Number(afterD1.version)],
    ['lost', 'テスト', archPrimary, 2],
  );
  const d2 = await call(USER.aoki, 'PATCH', `/deals/${dealArch}`, { version: d1.body.version, stage: 'proposal' });
  assert.equal(d2.status, 200, JSON.stringify(d2.body));
  const afterD2 = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dealArch]);
  assert.deepEqual([afterD2.stage, afterD2.primary_contact_id, Number(afterD2.version)], ['proposal', archPrimary, 3]);

  // Unrecorded expired synced_activity must NOT be deleted when confirmedKinds is smaller than kinds
  const syncConn = await idOf(
    "insert into rock.external_sync_connection (tenant_id, user_id, provider, account_email, enabled) values ($1, $2, 'google', 'prcg@example.test', false) returning id",
    [TENANT, USER.aoki],
  );
  const syncId = await idOf(
    "insert into rock.synced_activity (tenant_id, connection_id, user_id, provider, external_id, kind, subject, occurred_at) values ($1, $2, $3, 'google', $4, 'email', '残すべき同期', now() - interval '250 days') returning id",
    [TENANT, syncConn, USER.aoki, `gmail:${randomUUID()}`],
  );
  const pre = await getRetention();
  assert.equal(pre.preview.syncedActivities, 1);

  const extraKind = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts', 'deals', 'syncedActivities'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: pre.policy,
    confirmedContacts: pre.preview.contactsWithDeals,
  });
  assert.deepEqual([extraKind.status, extraKind.body.code], [409, 'RETENTION_CONFLICT']);
  assert.ok(await one('select id from rock.synced_activity where id = $1', [syncId]), 'synced_activity must not be deleted on RETENTION_CONFLICT');

  const fewerKind = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: pre.policy,
    confirmedContacts: pre.preview.contacts,
  });
  assert.deepEqual([fewerKind.status, fewerKind.body.code], [409, 'RETENTION_CONFLICT']);

  // Deals-only run matches preview.deals exactly
  const oldDealForSolo = await newOldWonDeal(accDst, 'PRCG単独商談アーカイブ', USER.aoki, null);
  const preDeals = await getRetention();
  assert.ok(preDeals.preview.deals >= 1);
  const soloDeals = await call(USER.director, 'POST', '/retention/run', { confirm: true, kinds: ['deals'] });
  assert.equal(soloDeals.status, 200, JSON.stringify(soloDeals.body));
  assert.equal(soloDeals.body.counts.deals, preDeals.preview.deals);
  assert.equal(soloDeals.body.counts.contacts, 0);
  assert.ok((await one('select archived_at from rock.deal where id = $1', [oldDealForSolo])).archived_at);

  // Clean up test synced_activity so later retention runs stay deterministic
  await db.write((q) => q('delete from rock.synced_activity where id = $1', [syncId]));
});

test('6.4 post-lock exclusion: exact preview/actual counts (1->0 and 2->1), role/note/primary preserved, and token rotation behavior', async () => {
  const baseline = await getRetention();
  assert.equal(baseline.preview.contacts, 0, 'test 2 requires zero leftover eligible contacts');

  const acc = await newAccount('PRCG除外商社', USER.aoki);

  // Case 1: single candidate (preview=1) excluded while retention waits on role-linked deal lock -> actual=0
  const cOut = await newOldContact(acc, 'PRCG単体除外', USER.aoki);
  const dSingle = await newOldWonDeal(acc, 'PRCG単体除外商談', USER.aoki, null);
  await db.write((q) => q("update rock.deal set stage = 'discovery', stage_since = now() where id = $1", [dSingle]));
  await addRole(dSingle, cOut, '残る単体メモ', true);
  const roleBefore1 = await one('select role, note, is_primary from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [dSingle, cOut]);
  const tokSingleBefore = (await one('select contact_roles_token from rock.deal where id = $1', [dSingle])).contact_roles_token;
  const pre1 = await getRetention();
  assert.equal(pre1.preview.contacts, 1);

  const res1 = await runWithLockWait(
    'post-lock-single-exclude',
    (q) => q('select id from rock.deal where id = $1 for update', [dSingle]),
    (trackedDb) => callWith(createApp(trackedDb), USER.director, 'POST', '/retention/run', retentionBody(pre1)),
    (q) => q('update rock.contact set updated_at = now() where id = $1', [cOut]),
  );
  assert.equal(res1.status, 200, JSON.stringify(res1.body));
  assert.equal(res1.body.counts.contacts, 0, 'actual count must be 0 when single candidate is excluded after lock');
  const cOutAfter = await one('select name, anonymized_at from rock.contact where id = $1', [cOut]);
  assert.deepEqual([cOutAfter.name, cOutAfter.anonymized_at], ['PRCG単体除外', null]);
  const rOutAfter = await one('select role, note, is_primary from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [dSingle, cOut]);
  assert.deepEqual(rOutAfter, roleBefore1, 'excluded contact role, note, and is_primary must be unchanged');
  assert.equal((await one('select contact_roles_token from rock.deal where id = $1', [dSingle])).contact_roles_token, tokSingleBefore, 'token must not rotate when excluded');

  // Case 2: two candidates on same deal (preview=2); 1 excluded, 1 anonymized -> actual=1, token rotates, excluded untouched
  const cStay = await newOldContact(acc, 'PRCG残存対象', USER.aoki);
  const cOut2 = await newOldContact(acc, 'PRCG片方除外', USER.aoki);
  const dPair = await newOldWonDeal(acc, 'PRCG二人商談', USER.aoki, null);
  await db.write((q) => q("update rock.deal set stage = 'discovery', stage_since = now() where id = $1", [dPair]));
  await addRole(dPair, cStay, '消えるメモA', false);
  await addRole(dPair, cOut2, '残るメモB', true);
  const roleBefore2 = await one('select role, note, is_primary from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [dPair, cOut2]);
  const tokPairBefore = (await one('select contact_roles_token from rock.deal where id = $1', [dPair])).contact_roles_token;
  const pre2 = await getRetention();
  assert.equal(pre2.preview.contacts, 2);

  const res2 = await runWithLockWait(
    'post-lock-pair-exclude',
    (q) => q('select id from rock.deal where id = $1 for update', [dPair]),
    (trackedDb) => callWith(createApp(trackedDb), USER.director, 'POST', '/retention/run', retentionBody(pre2)),
    (q) => q('update rock.contact set updated_at = now() where id = $1', [cOut2]),
  );
  assert.equal(res2.status, 200, JSON.stringify(res2.body));
  assert.equal(res2.body.counts.contacts, 1, 'actual count must be 1 when 1 of 2 candidates is excluded after lock');
  const cStayAfter = await one('select name, anonymized_at from rock.contact where id = $1', [cStay]);
  assert.equal(cStayAfter.name, '匿名化済み担当者');
  assert.ok(cStayAfter.anonymized_at);
  const rStayAfter = await one('select role, note, is_primary from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [dPair, cStay]);
  assert.deepEqual([rStayAfter.role, rStayAfter.note, rStayAfter.is_primary], ['evaluator', '', false]);
  const cOut2After = await one('select name, anonymized_at from rock.contact where id = $1', [cOut2]);
  assert.deepEqual([cOut2After.name, cOut2After.anonymized_at], ['PRCG片方除外', null]);
  const rOut2After = await one('select role, note, is_primary from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [dPair, cOut2]);
  assert.deepEqual(rOut2After, roleBefore2, 'excluded sibling contact role, note, and is_primary must be unchanged');
  assert.notEqual((await one('select contact_roles_token from rock.deal where id = $1', [dPair])).contact_roles_token, tokPairBefore, 'token must rotate when sibling role changed');
});

test('R-13 (7): real handlers contend with retention in BOTH orders for reopen, won->lost, primary change, and bulk update', async () => {
  const acc = await newAccount('PRCGステージ競合商社', USER.aoki);
  const verified: Array<{ scenario: string; order: string; holderPid: number; contenderPid: number }> = [];

  // 1. Reopen (won -> proposal)
  {
    const ctA = await newOldContact(acc, 'PRCG再開A', USER.aoki);
    const dA = await newOldWonDeal(acc, 'PRCG再開商談A', USER.aoki, ctA);
    const preA = await getRetention();
    const rA = await runRealContention(
      'reopen:handler_then_retention',
      'update rock.deal set name =',
      (hApp) => callWith(hApp, USER.aoki, 'PATCH', `/deals/${dA}`, { version: 1, stage: 'proposal' }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const dealA = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dA]);
    assert.deepEqual([dealA.stage, dealA.primary_contact_id, Number(dealA.version)], ['proposal', ctA, 2]);
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'reopen', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCG再開B', USER.aoki);
    const dB = await newOldWonDeal(acc, 'PRCG再開商談B', USER.aoki, ctB);
    const preB = await getRetention();
    const rB = await runRealContention(
      'reopen:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'PATCH', `/deals/${dB}`, { version: 1, stage: 'proposal' }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.equal(rB.contender.status, 200, JSON.stringify(rB.contender.body));
    const dealB = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dB]);
    assert.deepEqual([dealB.stage, dealB.primary_contact_id, Number(dealB.version)], ['proposal', ctB, 2]);
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'reopen', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  // 2. Closed-to-closed (won -> lost)
  {
    const ctA = await newOldContact(acc, 'PRCG終了変更A', USER.aoki);
    const dA = await newOldWonDeal(acc, 'PRCG終了商談A', USER.aoki, ctA);
    const stageSinceABefore = new Date((await one('select stage_since from rock.deal where id = $1', [dA])).stage_since).getTime();
    const preA = await getRetention();
    const rA = await runRealContention(
      'won_to_lost:handler_then_retention',
      'update rock.deal set name =',
      (hApp) => callWith(hApp, USER.aoki, 'PATCH', `/deals/${dA}`, { version: 1, stage: 'lost', lostReason: '競合' }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const dealA = await one('select stage, lost_reason, stage_since, version from rock.deal where id = $1', [dA]);
    assert.deepEqual([dealA.stage, dealA.lost_reason, Number(dealA.version)], ['lost', '競合', 2]);
    assert.ok(new Date(dealA.stage_since).getTime() > stageSinceABefore, 'stage_since must advance on won -> lost');
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'won_to_lost', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCG終了変更B', USER.aoki);
    const dB = await newOldWonDeal(acc, 'PRCG終了商談B', USER.aoki, ctB);
    const stageSinceBBefore = new Date((await one('select stage_since from rock.deal where id = $1', [dB])).stage_since).getTime();
    const preB = await getRetention();
    const rB = await runRealContention(
      'won_to_lost:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'PATCH', `/deals/${dB}`, { version: 1, stage: 'lost', lostReason: 'テスト' }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.equal(rB.contender.status, 200, JSON.stringify(rB.contender.body));
    const dealB = await one('select stage, lost_reason, stage_since, version from rock.deal where id = $1', [dB]);
    assert.deepEqual([dealB.stage, dealB.lost_reason, Number(dealB.version)], ['lost', 'テスト', 2]);
    assert.ok(new Date(dealB.stage_since).getTime() > stageSinceBBefore, 'stage_since must advance on won -> lost');
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'won_to_lost', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  // 3. Simultaneous primaryContactId change + stage change
  {
    const ctA = await newOldContact(acc, 'PRCG新主担当A', USER.aoki);
    const dA = await newOldWonDeal(acc, 'PRCG主担当変更商談A', USER.aoki, null);
    const preA = await getRetention();
    const rA = await runRealContention(
      'primary_change:handler_then_retention',
      'update rock.deal set name =',
      (hApp) => callWith(hApp, USER.aoki, 'PATCH', `/deals/${dA}`, { version: 1, stage: 'proposal', primaryContactId: ctA }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const dealA = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dA]);
    assert.deepEqual([dealA.stage, dealA.primary_contact_id, Number(dealA.version)], ['proposal', ctA, 2]);
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'primary_change', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCG新主担当B', USER.aoki);
    const dB = await newOldWonDeal(acc, 'PRCG主担当変更商談B', USER.aoki, null);
    const preB = await getRetention();
    const rB = await runRealContention(
      'primary_change:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'PATCH', `/deals/${dB}`, { version: 1, stage: 'proposal', primaryContactId: ctB }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.deepEqual([rB.contender.status, rB.contender.body.code], [422, 'CONTACT_ANONYMIZED']);
    const dealB = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dB]);
    assert.deepEqual([dealB.stage, dealB.primary_contact_id, Number(dealB.version)], ['won', null, 1]);
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'primary_change', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  // 4. Bulk stage update (POST /deals/bulk)
  {
    const ctA = await newOldContact(acc, 'PRCG一括A', USER.aoki);
    const dA = await newOldWonDeal(acc, 'PRCG一括商談A', USER.aoki, ctA);
    const preA = await getRetention();
    const rA = await runRealContention(
      'bulk_stage:handler_then_retention',
      'update rock.deal set name =',
      (hApp) => callWith(hApp, USER.aoki, 'POST', '/deals/bulk', {
        ids: [dA], action: 'update', patch: { stage: 'proposal' }, versions: { [dA]: 1 },
      }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.deepEqual(rA.holder.body.failed, []);
    assert.deepEqual(rA.holder.body.updated, [dA]);
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const dealA = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dA]);
    assert.deepEqual([dealA.stage, dealA.primary_contact_id, Number(dealA.version)], ['proposal', ctA, 2]);
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'bulk_stage', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCG一括B', USER.aoki);
    const dB = await newOldWonDeal(acc, 'PRCG一括商談B', USER.aoki, ctB);
    const preB = await getRetention();
    const rB = await runRealContention(
      'bulk_stage:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'POST', '/deals/bulk', {
        ids: [dB], action: 'update', patch: { stage: 'proposal' }, versions: { [dB]: 1 },
      }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.equal(rB.contender.status, 200, JSON.stringify(rB.contender.body));
    assert.deepEqual(rB.contender.body.failed, []);
    assert.deepEqual(rB.contender.body.updated, [dB]);
    const dealB = await one('select stage, primary_contact_id, version from rock.deal where id = $1', [dB]);
    assert.deepEqual([dealB.stage, dealB.primary_contact_id, Number(dealB.version)], ['proposal', ctB, 2]);
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'bulk_stage', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  assert.equal(verified.length, 8);
});

test('R-13 (3)(6): real handlers contend with retention in BOTH orders for contact update, task create, and task restore', async () => {
  const acc = await newAccount('PRCG連絡先タスク競合', USER.aoki);
  const verified: Array<{ scenario: string; order: string; holderPid: number; contenderPid: number }> = [];

  // R-13 (3): PATCH /contacts/:id vs retention
  {
    const ctA = await newOldContact(acc, 'PRCG更新A', USER.aoki);
    const preA = await getRetention();
    const rA = await runRealContention(
      'contact_update:handler_then_retention',
      'update rock.contact set name =',
      (hApp) => callWith(hApp, USER.aoki, 'PATCH', `/contacts/${ctA}`, { version: 1, title: '更新済み' }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const ctARow = await one('select title, version, anonymized_at from rock.contact where id = $1', [ctA]);
    assert.deepEqual([ctARow.title, Number(ctARow.version), ctARow.anonymized_at], ['更新済み', 2, null]);
    verified.push({ scenario: 'contact_update', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCG更新B', USER.aoki);
    const preB = await getRetention();
    const rB = await runRealContention(
      'contact_update:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'PATCH', `/contacts/${ctB}`, { version: 1, name: '上書き禁止' }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.deepEqual([rB.contender.status, rB.contender.body.code], [422, 'CONTACT_ANONYMIZED']);
    assert.equal((await one('select name from rock.contact where id = $1', [ctB])).name, '匿名化済み担当者');
    verified.push({ scenario: 'contact_update', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  // R-13 (6)-1: POST /tasks (new contact link) vs retention
  {
    const ctA = await newOldContact(acc, 'PRCGタスク作成A', USER.aoki);
    const preA = await getRetention();
    const rA = await runRealContention(
      'task_create:handler_then_retention',
      'insert into rock.task',
      (hApp) => callWith(hApp, USER.aoki, 'POST', '/tasks', { title: '同時タスクA', contactId: ctA }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 201, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    assert.equal((await one('select count(*)::int as n from rock.task where contact_id = $1', [ctA])).n, 1);
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'task_create', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCGタスク作成B', USER.aoki);
    const preB = await getRetention();
    const rB = await runRealContention(
      'task_create:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'POST', '/tasks', { title: '同時タスクB', contactId: ctB }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.deepEqual([rB.contender.status, rB.contender.body.code], [422, 'CONTACT_ANONYMIZED']);
    assert.equal((await one('select count(*)::int as n from rock.task where contact_id = $1', [ctB])).n, 0, 'rejected task creation must leave 0 tasks');
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'task_create', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  // R-13 (6)-2: POST /tasks/:id/restore vs retention
  {
    const ctA = await newOldContact(acc, 'PRCGタスク復元A', USER.aoki);
    const taskAId = await idOf(
      "insert into rock.task (tenant_id, assignee_id, created_by, title, status, contact_id, archived_at) values ($1, $2, $2, '復元A', 'open', $3, now()) returning id",
      [TENANT, USER.aoki, ctA],
    );
    const preA = await getRetention();
    const rA = await runRealContention(
      'task_restore:handler_then_retention',
      'update rock.task set archived_at = null',
      (hApp) => callWith(hApp, USER.aoki, 'POST', `/tasks/${taskAId}/restore`, { version: 1 }),
      (cApp) => callWith(cApp, USER.director, 'POST', '/retention/run', retentionBody(preA)),
    );
    assert.equal(rA.blockedVerified, true);
    assert.equal(rA.holder.status, 200, JSON.stringify(rA.holder.body));
    assert.equal(rA.contender.status, 200, JSON.stringify(rA.contender.body));
    assert.equal(rA.contender.body.counts.contacts, 0);
    const taskARow = await one('select archived_at, contact_id, version from rock.task where id = $1', [taskAId]);
    assert.deepEqual([taskARow.archived_at, taskARow.contact_id, Number(taskARow.version)], [null, ctA, 2]);
    assert.equal((await one('select anonymized_at from rock.contact where id = $1', [ctA])).anonymized_at, null);
    verified.push({ scenario: 'task_restore', order: 'handler_then_retention', holderPid: rA.holderPid, contenderPid: rA.contenderPid });

    const ctB = await newOldContact(acc, 'PRCGタスク復元B', USER.aoki);
    const taskBId = await idOf(
      "insert into rock.task (tenant_id, assignee_id, created_by, title, status, contact_id, archived_at) values ($1, $2, $2, '復元B', 'open', $3, now()) returning id",
      [TENANT, USER.aoki, ctB],
    );
    const preB = await getRetention();
    const rB = await runRealContention(
      'task_restore:retention_then_handler',
      'update rock.contact c',
      (hApp) => callWith(hApp, USER.director, 'POST', '/retention/run', retentionBody(preB)),
      (cApp) => callWith(cApp, USER.aoki, 'POST', `/tasks/${taskBId}/restore`, { version: 1 }),
    );
    assert.equal(rB.blockedVerified, true);
    assert.equal(rB.holder.status, 200, JSON.stringify(rB.holder.body));
    assert.equal(rB.holder.body.counts.contacts, 1);
    assert.equal(rB.contender.status, 200, JSON.stringify(rB.contender.body));
    const taskBRow = await one('select archived_at, contact_id, version from rock.task where id = $1', [taskBId]);
    assert.deepEqual([taskBRow.archived_at, taskBRow.contact_id, Number(taskBRow.version)], [null, ctB, 2]);
    assert.ok((await one('select anonymized_at from rock.contact where id = $1', [ctB])).anonymized_at);
    verified.push({ scenario: 'task_restore', order: 'retention_then_handler', holderPid: rB.holderPid, contenderPid: rB.contenderPid });
  }

  assert.equal(verified.length, 6);
});

async function snapshotReanonymizeState(dealId: string, contactIds: string[]) {
  const rows = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows;
  return {
    failureAudits: Number((await one(
      "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'contact.reanonymize' and outcome = 'failure'",
      [TENANT],
    )).n),
    successAudits: Number((await one(
      "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'contact.reanonymize' and outcome = 'success'",
      [TENANT],
    )).n),
    dealToken: String((await one('select contact_roles_token from rock.deal where id = $1', [dealId])).contact_roles_token),
    roles: await rows(
      'select id, contact_id, role, note, is_primary, updated_at::text as updated_at from rock.deal_contact_role where deal_id = $1 order by id',
      [dealId],
    ),
    contacts: await rows(
      'select id, name, title, department, email, phone, mobile, custom, is_primary, version, anonymized_at::text as anonymized_at from rock.contact where id = any($1::uuid[]) order by id',
      [contactIds],
    ),
  };
}

async function assertFailureAuditAndRollback(
  before: Awaited<ReturnType<typeof snapshotReanonymizeState>>,
  dealId: string,
  contactIds: string[],
  expected: { actorId: string; errorCode: string; approvalId: string; fingerprint: string },
) {
  const after = await snapshotReanonymizeState(dealId, contactIds);
  assert.equal(after.failureAudits, before.failureAudits + 1, 'failure audit must increase by exactly 1');
  assert.equal(after.successAudits, before.successAudits, 'success audit must not increase on failure');
  assert.equal(after.dealToken, before.dealToken, 'deal contact_roles_token must remain unchanged');
  assert.deepEqual(after.roles, before.roles, 'deal_contact_role rows must remain unchanged');
  assert.deepEqual(after.contacts, before.contacts, 'contact rows must remain unchanged');
  const latest = await one(
    "select actor_id, detail from rock.audit_event where tenant_id = $1 and action = 'contact.reanonymize' and outcome = 'failure' order by id desc limit 1",
    [TENANT],
  );
  assert.equal(String(latest.actor_id).toLowerCase(), expected.actorId.toLowerCase());
  assert.equal(latest.detail.errorCode, expected.errorCode);
  assert.equal(latest.detail.approvalId, expected.approvalId);
  assert.equal(latest.detail.fingerprint, expected.fingerprint);
}

test('R-23 CLI remaining failure cases: same-count target swap (ID only), new added target, version change, extra row changed, and mid-lock admin revocation', async () => {
  const acc = await newAccount('PRCG再匿名商社', USER.aoki);
  const ctA = await newOldContact(acc, 'PRCG再匿名A', USER.aoki);
  const ctB = await newOldContact(acc, 'PRCG再匿名B', USER.aoki);
  const deal = await newOldWonDeal(acc, 'PRCG再匿名商談', USER.aoki, null);
  await db.write((q) => q("update rock.deal set stage = 'discovery', stage_since = now() where id = $1", [deal]));
  await addRole(deal, ctA, 'メモA', false);
  await addRole(deal, ctB, '', false);
  await anonymizeDirectly(ctA);
  await anonymizeDirectly(ctB);

  // Pin both role rows to the exact same microsecond timestamp so only row/contact IDs differ on swap.
  const FIXED_TS = '2026-06-01T12:00:00.123456Z';
  await db.write((q) => q(
    'update rock.deal_contact_role set updated_at = $2::timestamptz where deal_id = $1',
    [deal, FIXED_TS],
  ));

  const baseInspect = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  const fpA = baseInspect.tenants[0].fingerprint;
  assert.equal(baseInspect.tenants[0].counts.dirtyRoles, 1);
  const dirtyBeforeSwap = await one(
    `select id, deal_id, contact_id, is_primary, (note <> '') as has_note,
            to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_us
       from rock.deal_contact_role
      where deal_id = $1 and (note <> '' or is_primary = true)`,
    [deal],
  );
  assert.equal(dirtyBeforeSwap.updated_at_us, FIXED_TS);

  const baseOpts = {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRCG-001',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: fpA,
    reason: 'pre_pr_c_remediation' as const,
    apply: true,
  };

  // 1. Same-count target swap with IDENTICAL deal_id, dirty kind, and microsecond updated_at (only row ID / contact ID differ!)
  await db.write(async (q) => {
    await q("update rock.deal_contact_role set note = '', updated_at = $3::timestamptz where deal_id = $1 and contact_id = $2", [deal, ctA, FIXED_TS]);
    await q("update rock.deal_contact_role set note = 'メモB', updated_at = $3::timestamptz where deal_id = $1 and contact_id = $2", [deal, ctB, FIXED_TS]);
  });
  const dirtyAfterSwap = await one(
    `select id, deal_id, contact_id, is_primary, (note <> '') as has_note,
            to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_us
       from rock.deal_contact_role
      where deal_id = $1 and (note <> '' or is_primary = true)`,
    [deal],
  );
  assert.equal(dirtyAfterSwap.deal_id, dirtyBeforeSwap.deal_id);
  assert.equal(dirtyAfterSwap.updated_at_us, dirtyBeforeSwap.updated_at_us);
  assert.equal(dirtyAfterSwap.is_primary, dirtyBeforeSwap.is_primary);
  assert.equal(dirtyAfterSwap.has_note, dirtyBeforeSwap.has_note);
  assert.notEqual(dirtyAfterSwap.id, dirtyBeforeSwap.id);
  assert.notEqual(dirtyAfterSwap.contact_id, dirtyBeforeSwap.contact_id);

  const swapInsp = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  assert.equal(swapInsp.tenants[0].counts.dirtyRoles, 1);
  assert.notEqual(swapInsp.tenants[0].fingerprint, fpA, 'fingerprint must change on ID-only target swap');
  const beforeSwapFail = await snapshotReanonymizeState(deal, [ctA, ctB]);
  const swapRes = await runContactReanonymize(db.app!, CFG, baseOpts, SYNTHETIC_ENV);
  assert.equal(swapRes.ok, false);
  assert.equal(swapRes.errorCode, 'FINGERPRINT_MISMATCH');
  assert.equal(swapRes.wroteFailureAudit, true);
  await assertFailureAuditAndRollback(beforeSwapFail, deal, [ctA, ctB], {
    actorId: baseOpts.actorId, errorCode: 'FINGERPRINT_MISMATCH', approvalId: baseOpts.approvalId, fingerprint: fpA,
  });

  // 2. Newly added dirty target
  const fpB = swapInsp.tenants[0].fingerprint;
  await db.write((q) => q("update rock.deal_contact_role set note = '追加メモA', updated_at = updated_at + interval '1 microsecond' where deal_id = $1 and contact_id = $2", [deal, ctA]));
  const beforeAddedFail = await snapshotReanonymizeState(deal, [ctA, ctB]);
  const addedRes = await runContactReanonymize(db.app!, CFG, { ...baseOpts, fingerprint: fpB }, SYNTHETIC_ENV);
  assert.equal(addedRes.ok, false);
  assert.equal(addedRes.errorCode, 'FINGERPRINT_MISMATCH');
  assert.equal(addedRes.wroteFailureAudit, true);
  await assertFailureAuditAndRollback(beforeAddedFail, deal, [ctA, ctB], {
    actorId: baseOpts.actorId, errorCode: 'FINGERPRINT_MISMATCH', approvalId: baseOpts.approvalId, fingerprint: fpB,
  });

  // 3. Extra/unexpected row returned during update (over-change CHANGE_SET_MISMATCH)
  const bothInsp = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  const fpBoth = bothInsp.tenants[0].fingerprint;
  const unexpectedId = randomUUID().toLowerCase();
  const extraRowDb = {
    ...db.app!,
    write: (fn: (q: any) => Promise<any>) => db.app!.write((q) => fn(async (sql: string, params?: any[]) => {
      const res = await q(sql, params);
      if (sql.includes('update rock.deal_contact_role') && sql.includes('returning r.id, r.deal_id')) {
        return { ...res, rows: [...res.rows, { id: unexpectedId, deal_id: deal }], rowCount: res.rows.length + 1 };
      }
      return res;
    })),
  };
  const beforeExtraFail = await snapshotReanonymizeState(deal, [ctA, ctB]);
  const extraRes = await runContactReanonymize(extraRowDb, CFG, { ...baseOpts, fingerprint: fpBoth }, SYNTHETIC_ENV);
  assert.equal(extraRes.ok, false);
  assert.equal(extraRes.errorCode, 'CHANGE_SET_MISMATCH');
  assert.equal(extraRes.wroteFailureAudit, true);
  await assertFailureAuditAndRollback(beforeExtraFail, deal, [ctA, ctB], {
    actorId: baseOpts.actorId, errorCode: 'CHANGE_SET_MISMATCH', approvalId: baseOpts.approvalId, fingerprint: fpBoth,
  });

  // 4. Mid-lock admin revocation (2 connections, verified pg_blocking_pids on exact CLI contender PID)
  const secondAdmin = randomUUID().toLowerCase();
  const adminRoleId = (await one('select role_id from rock.app_user where id = $1', [USER.director])).role_id as string;
  await db.write((q) => q(
    "insert into rock.app_user (id, tenant_id, role_id, name, sort, email, active) values ($1, $2, $3, '第二管理者', 99, 'admin2-prcg@example.test', true)",
    [secondAdmin, TENANT, adminRoleId],
  ));
  try {
    const beforeRevFail = await snapshotReanonymizeState(deal, [ctA, ctB]);
    const revRes = await runWithLockWait(
      'mid-lock-admin-revocation',
      (q) => q('update rock.app_user set active = false where tenant_id = $1 and id = $2', [TENANT, secondAdmin]),
      (trackedDb) => runContactReanonymize(trackedDb.app!, CFG, { ...baseOpts, actorId: secondAdmin, fingerprint: fpBoth }, SYNTHETIC_ENV),
    );
    assert.equal(revRes.ok, false);
    assert.equal(revRes.errorCode, 'ACTOR_NOT_ADMIN');
    assert.equal(revRes.wroteFailureAudit, true);
    await assertFailureAuditAndRollback(beforeRevFail, deal, [ctA, ctB], {
      actorId: secondAdmin, errorCode: 'ACTOR_NOT_ADMIN', approvalId: baseOpts.approvalId, fingerprint: fpBoth,
    });
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = $1', [secondAdmin]));
  }

  // 5. Contact version change only (re-entered legacy row via NOT VALID constraint)
  const constraintDef = (await one(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
  )).def as string;
  const legacyCt = randomUUID().toLowerCase();
  try {
    await db.write(async (q) => {
      await q('alter table rock.contact drop constraint contact_anonymized_invariants');
      await q(
        "insert into rock.contact (id, tenant_id, account_id, owner_id, name, is_primary, anonymized_at) values ($1, $2, $3, $4, '再入力テスト', true, now())",
        [legacyCt, TENANT, acc, USER.aoki],
      );
      await q(`alter table rock.contact add constraint contact_anonymized_invariants ${constraintDef} not valid`);
    });
    const verBefore = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
    const fpVer1 = verBefore.tenants[0].fingerprint;
    // Drop/re-attach NOT VALID in same tx since even NOT VALID CHECK enforces on UPDATE.
    await db.write(async (q) => {
      await q('alter table rock.contact drop constraint contact_anonymized_invariants');
      await q('update rock.contact set version = version + 1 where id = $1', [legacyCt]);
      await q(`alter table rock.contact add constraint contact_anonymized_invariants ${constraintDef} not valid`);
    });
    const beforeVerFail = await snapshotReanonymizeState(deal, [ctA, ctB, legacyCt]);
    const verMismatch = await runContactReanonymize(db.app!, CFG, { ...baseOpts, fingerprint: fpVer1 }, SYNTHETIC_ENV);
    assert.equal(verMismatch.ok, false);
    assert.equal(verMismatch.errorCode, 'FINGERPRINT_MISMATCH');
    assert.equal(verMismatch.wroteFailureAudit, true);
    await assertFailureAuditAndRollback(beforeVerFail, deal, [ctA, ctB, legacyCt], {
      actorId: baseOpts.actorId, errorCode: 'FINGERPRINT_MISMATCH', approvalId: baseOpts.approvalId, fingerprint: fpVer1,
    });
  } finally {
    await db.write(async (q) => {
      await q(
        "update rock.contact set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '', custom = '{}'::jsonb, is_primary = false where id = $1",
        [legacyCt],
      );
      await q('alter table rock.contact validate constraint contact_anonymized_invariants');
    });
    assert.equal(
      (await one("select convalidated from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'")).convalidated,
      true,
    );
  }
});
