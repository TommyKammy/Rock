import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { setAttachmentStorageForTest } from '../src/modules/attachments.ts';
import { isLockConflictPgError, runWriteWithLockConflict, withLockConflictDb } from '../src/lock-conflict.ts';
import {
  buildPublicReport,
  compareSnapshots,
  inspectMergeOrphans,
  type OrphanSnapshot,
  runMergeOrphanInspectCli,
} from '../src/merge-orphan-inspect-cli.ts';
import { sha256Hex } from '../src/request-auth.ts';
import { HttpError } from '../src/access.ts';

const DB = 'rock_mvp_test_pra_locks';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
process.env.ROCK_DATA_MODE = 'synthetic-only';
process.env.ROCK_SYNTHETIC_ONLY_APPROVER = 'test-po';
process.env.ROCK_SYNTHETIC_ONLY_PURPOSE = 'pra-locks-test';
process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2099-01-01T00:00:00Z';
process.env.ROCK_PUBLIC_API_ENABLED = 'true';
process.env.ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN = '1000';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

const storedObjects = new Map<string, { body: Uint8Array; contentType: string }>();
const deletedKeys: string[] = [];
let putHook: ((key: string) => Promise<void>) | undefined;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
  setAttachmentStorageForTest({
    backend: 'local',
    put: async (key, body, contentType) => {
      if (putHook) await putHook(key);
      storedObjects.set(key, { body, contentType });
    },
    get: async (key) => {
      const hit = storedObjects.get(key);
      if (!hit) throw new Error('ENOENT');
      return hit.body;
    },
    del: async (key) => {
      deletedKeys.push(key);
      storedObjects.delete(key);
    },
  });
});

after(async () => {
  setAttachmentStorageForTest(undefined);
  await db.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const r = await app.request('/api' + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(user ? { 'x-rock-user': user } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text, headers: r.headers };
}

async function uploadAttachment(user: string, objectType: string, objectId: string, name = 'memo.txt', content = 'hello') {
  const form = new FormData();
  form.set('objectType', objectType);
  form.set('objectId', objectId);
  form.set('file', new File([content], name, { type: 'text/plain' }));
  const r = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': user },
    body: form,
  });
  const text = await r.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}

const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
const idOf = async (sql: string, params: unknown[] = []) => String((await db.write((q) => q(sql, params))).rows[0].id);

const until = async (what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 4500) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
};

const pidOf = async (q: Parameters<Parameters<typeof db.write>[0]>[0]): Promise<number> =>
  Number((await q('select pg_backend_pid() as pid')).rows[0].pid);

const blockedBy = async (pid: number): Promise<number[]> =>
  (await rows('select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))', [pid]))
    .map((r) => Number(r.pid));

const blockedTreeCount = async (rootPid: number): Promise<number> => {
  const r = await one(
    `with recursive tree(pid) as (
       select $1::int
       union
       select a.pid
         from pg_stat_activity a
         join tree t on t.pid = any(pg_blocking_pids(a.pid))
        where a.datname = current_database()
     )
     select (count(*) - 1)::int as n from tree`,
    [rootPid],
  );
  return Number(r.n);
};

const newAccount = (name: string, ownerId = USER.aoki, parentId: string | null = null) =>
  idOf('insert into rock.account (tenant_id, owner_id, name, parent_account_id) values ($1,$2,$3,$4) returning id', [TENANT, ownerId, name, parentId]);
const newContact = (accountId: string, name: string, ownerId = USER.aoki) =>
  idOf('insert into rock.contact (tenant_id, account_id, owner_id, name) values ($1,$2,$3,$4) returning id', [TENANT, accountId, ownerId, name]);
const newDeal = (accountId: string, name: string, ownerId = USER.aoki, primaryContactId: string | null = null, stage = 'discovery') =>
  idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id) values ($1,$2,$3,$4,$5,100000,'2027-06-30',$6) returning id", [TENANT, accountId, ownerId, name, stage, primaryContactId]);
const newLead = (companyName: string, ownerId = USER.aoki) =>
  idOf("insert into rock.lead (tenant_id, owner_id, company_name, contact_name, email, status) values ($1,$2,$3,'リード担当','lead@example.test','qualified') returning id", [TENANT, ownerId, companyName]);
const newProduct = async (code: string) => {
  const r = await call(USER.director, 'POST', '/products', {
    code, name: `PR-A製品 ${code}`, unitPrice: 10000, costPrice: 3000, defaultTaxRate: 10, billingCycle: 'annual',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return String(r.body.id);
};
const newContract = (accountId: string, title: string, ownerId = USER.aoki) =>
  idOf("insert into rock.contract (tenant_id, contract_number, account_id, title, status, start_date, end_date, owner_id, created_by) values ($1,'CT-' || gen_random_uuid(),$2,$3,'active','2026-01-01','2026-12-31',$4,$4) returning id", [TENANT, accountId, title, ownerId]);
const newTask = (ownerId: string, extra: { accountId?: string | null; contactId?: string | null; archived?: boolean } = {}) =>
  idOf(
    `insert into rock.task (tenant_id, title, assignee_id, created_by, account_id, contact_id, archived_at)
     values ($1, 'PR-Aタスク', $2, $2, $3, $4, $5) returning id`,
    [TENANT, ownerId, extra.accountId ?? null, extra.contactId ?? null, extra.archived ? new Date() : null],
  );
const newCase = (accountId: string, subject: string, ownerId = USER.aoki, contactId: string | null = null) =>
  idOf(
    `insert into rock."case" (tenant_id, case_number, account_id, contact_id, subject, owner_id, created_by)
     values ($1, 'CS-' || gen_random_uuid(), $2, $3, $4, $5, $5) returning id`,
    [TENANT, accountId, contactId, subject, ownerId],
  );

const merge = (entity: 'account' | 'contact', primaryId: string, duplicateIds: string[]) =>
  call(USER.east, 'POST', '/duplicates/merge', { entity, primaryId, duplicateIds });

async function countAccountOrphans(dupId: string): Promise<Record<string, number>> {
  const r = await one(
    `select
       (select count(*)::int from rock.deal where tenant_id=$1 and account_id=$2) as deals,
       (select count(*)::int from rock.contact where tenant_id=$1 and account_id=$2) as contacts,
       (select count(*)::int from rock.contract where tenant_id=$1 and account_id=$2) as contracts,
       (select count(*)::int from rock.installed_asset where tenant_id=$1 and account_id=$2) as assets,
       (select count(*)::int from rock."case" where tenant_id=$1 and account_id=$2) as cases,
       (select count(*)::int from rock.task where tenant_id=$1 and account_id=$2) as tasks,
       (select count(*)::int from rock.account where tenant_id=$1 and parent_account_id=$2) as children,
       (select count(*)::int from rock.attachment where tenant_id=$1 and object_type='account' and object_id=$2) as attachments,
       (select count(*)::int from rock.lead where tenant_id=$1 and converted_account_id=$2) as leads`,
    [TENANT, dupId],
  );
  return r;
}

async function countContactOrphans(dupId: string): Promise<Record<string, number>> {
  const r = await one(
    `select
       (select count(*)::int from rock.deal where tenant_id=$1 and primary_contact_id=$2) as deals,
       (select count(*)::int from rock."case" where tenant_id=$1 and contact_id=$2) as cases,
       (select count(*)::int from rock.task where tenant_id=$1 and contact_id=$2) as tasks,
       (select count(*)::int from rock.deal_contact_role where tenant_id=$1 and contact_id=$2) as roles,
       (select count(*)::int from rock.lead where tenant_id=$1 and converted_contact_id=$2) as leads,
       (select count(*)::int from rock.attachment where tenant_id=$1 and object_type='contact' and object_id=$2) as attachments`,
    [TENANT, dupId],
  );
  return r;
}

/**
 * Starts a reference write while holding a lock on `targetTable.targetId` so the write hits its `FOR KEY SHARE`
 * lock wait deterministically, then launches `other` after the write blocks (or vice versa) and releases.
 */
async function raceWithRowLock<A, B>(
  targetTable: 'account' | 'contact',
  targetId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  let firstP!: Promise<A>;
  let secondP!: Promise<B>;
  let firstDone = false;
  let secondDone = false;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q(`select id from rock.${targetTable} where id = $1 for update`, [targetId]);
    firstP = first().finally(() => { firstDone = true; });
    await until(`first op waits on ${targetTable} or settles`, async () => firstDone || (await blockedTreeCount(pid)) >= 1);
    secondP = second().finally(() => { secondDone = true; });
    await until(`second op waits on ${targetTable} tree or settles`, async () => secondDone || (await blockedTreeCount(pid)) >= (firstDone ? 1 : 2));
  });
  return Promise.all([firstP, secondP]);
}

async function issuePublicApiToken(userId: string, scopes: string[]): Promise<string> {
  const raw = `rock_pat_${TENANT}.${randomBytes(32).toString('base64url')}`;
  await runWithTenant(TENANT, () => db.write((q) => q(
    `insert into rock.api_token (tenant_id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_by)
     values ($1, $2, 'pra-test', $3, $4, $5::jsonb, now() + interval '7 days', $6)`,
    [TENANT, userId, sha256Hex(raw), raw.slice(-8), JSON.stringify(scopes), USER.director],
  )));
  return raw;
}

test('account merge concurrent with every account-referencing write leaves zero orphans on merged source', async () => {
  const productId = await newProduct('PRA-ACC-P1');

  const ops: Array<{ name: string; run: (dup: string) => Promise<{ status: number; body: any }> }> = [
    {
      name: 'deal create',
      run: (dup) => call(USER.east, 'POST', '/deals', { accountId: dup, name: '同時作成商談', stage: 'discovery', amount: 50000, closeDate: '2027-06-30' }),
    },
    {
      name: 'contract direct create',
      run: (dup) => call(USER.east, 'POST', '/contracts', { accountId: dup, title: '直接契約', startDate: '2027-01-01', endDate: '2027-12-31' }),
    },
    {
      name: 'contract from confirmed quote',
      run: async (dup) => {
        const dId = await newDeal(dup, '見積元商談');
        const qRes = await call(USER.east, 'POST', '/quotes', { dealId: dId, title: '確定見積', lines: [{ productId, quantity: 1 }] });
        assert.equal(qRes.status, 201, JSON.stringify(qRes.body));
        const conf = await call(USER.east, 'POST', `/quotes/${qRes.body.id}/confirm`, { version: qRes.body.version });
        assert.equal(conf.status, 200, JSON.stringify(conf.body));
        return call(USER.east, 'POST', '/contracts', { fromQuoteId: qRes.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
      },
    },
    {
      name: 'contract renew',
      run: async (dup) => {
        const ctId = await newContract(dup, '更新元契約');
        const v = (await one('select version from rock.contract where id = $1', [ctId])).version;
        return call(USER.east, 'POST', `/contracts/${ctId}/renew`, { version: v });
      },
    },
    {
      name: 'asset create',
      run: (dup) => call(USER.east, 'POST', '/assets', { accountId: dup, name: '同時作成資産' }),
    },
    {
      name: 'case create',
      run: (dup) => call(USER.east, 'POST', '/cases', { accountId: dup, subject: '同時作成ケース' }),
    },
    {
      name: 'task create',
      run: (dup) => call(USER.east, 'POST', '/tasks', { title: '同時作成タスク', accountId: dup }),
    },
    {
      name: 'task update',
      run: async (dup) => {
        const tId = await newTask(USER.aoki);
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        return call(USER.east, 'PATCH', `/tasks/${tId}`, { version: v, accountId: dup });
      },
    },
    {
      name: 'task restore',
      run: async (dup) => {
        const tId = await newTask(USER.aoki, { accountId: dup, archived: true });
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        return call(USER.east, 'POST', `/tasks/${tId}/restore`, { version: v });
      },
    },
    {
      name: 'contact create',
      run: (dup) => call(USER.east, 'POST', '/contacts', { accountId: dup, name: '同時作成担当者' }),
    },
    {
      name: 'contact restore',
      run: async (dup) => {
        const cId = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, archived_at) values ($1,$2,$3,'復元担当者',now()) returning id", [TENANT, dup, USER.aoki]);
        const v = (await one('select version from rock.contact where id = $1', [cId])).version;
        return call(USER.east, 'POST', `/contacts/${cId}/restore`, { version: v });
      },
    },
    {
      name: 'attachment create',
      run: (dup) => uploadAttachment(USER.east, 'account', dup, 'acc.txt', 'data'),
    },
    {
      name: 'lead convert',
      run: async (dup) => {
        const lId = await newLead('変換取引先');
        return call(USER.east, 'POST', `/leads/${lId}/convert`, { accountId: dup, dealName: '変換商談' });
      },
    },
    {
      name: 'parent account set',
      run: async (dup) => {
        const child = await newAccount('子候補取引先');
        const v = (await one('select version from rock.account where id = $1', [child])).version;
        return call(USER.east, 'PATCH', `/accounts/${child}`, { version: v, parentAccountId: dup });
      },
    },
    {
      name: 'CSV import contacts',
      run: (dup) => call(USER.east, 'POST', '/imports/contacts', { csv: `accountId,name,email,ownerEmail\n${dup},CSV担当A,csv-41@example.test,aoki@rock.example\n` }),
    },
    {
      name: 'CSV import deals',
      run: (dup) => call(USER.east, 'POST', '/imports/deals', { csv: `accountId,name,stage,amount,closeDate,ownerEmail\n${dup},CSV商談A,discovery,10000,2027-06-30,aoki@rock.example\n` }),
    },
  ];

  // Test both orders (merge first waiting, write first waiting) for representative & full matrix.
  for (const op of ops) {
    for (const order of ['merge-first', 'write-first'] as const) {
      const primary = await newAccount(`統合先 ${op.name} ${order}`);
      const dup = await newAccount(`統合元 ${op.name} ${order}`);
      // Setup before taking the row lock so setup queries don't block prematurely.
      let runWrite: () => Promise<{ status: number; body: any }>;
      if (op.name === 'contract from confirmed quote') {
        const dId = await newDeal(dup, '見積元商談');
        const qRes = await call(USER.east, 'POST', '/quotes', { dealId: dId, title: '確定見積', lines: [{ productId, quantity: 1 }] });
        const conf = await call(USER.east, 'POST', `/quotes/${qRes.body.id}/confirm`, { version: qRes.body.version });
        assert.equal(conf.status, 200);
        runWrite = () => call(USER.east, 'POST', '/contracts', { fromQuoteId: qRes.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
      } else if (op.name === 'contract renew') {
        const ctId = await newContract(dup, '更新元契約');
        const v = (await one('select version from rock.contract where id = $1', [ctId])).version;
        runWrite = () => call(USER.east, 'POST', `/contracts/${ctId}/renew`, { version: v });
      } else if (op.name === 'task update') {
        const tId = await newTask(USER.aoki);
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        runWrite = () => call(USER.east, 'PATCH', `/tasks/${tId}`, { version: v, accountId: dup });
      } else if (op.name === 'task restore') {
        const tId = await newTask(USER.aoki, { accountId: dup, archived: true });
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        runWrite = () => call(USER.east, 'POST', `/tasks/${tId}/restore`, { version: v });
      } else if (op.name === 'contact restore') {
        const cId = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, archived_at) values ($1,$2,$3,'復元担当者',now()) returning id", [TENANT, dup, USER.aoki]);
        const v = (await one('select version from rock.contact where id = $1', [cId])).version;
        runWrite = () => call(USER.east, 'POST', `/contacts/${cId}/restore`, { version: v });
      } else if (op.name === 'lead convert') {
        const lId = await newLead('変換取引先');
        runWrite = () => call(USER.east, 'POST', `/leads/${lId}/convert`, { accountId: dup, dealName: '変換商談' });
      } else if (op.name === 'parent account set') {
        const child = await newAccount('子候補取引先');
        const v = (await one('select version from rock.account where id = $1', [child])).version;
        runWrite = () => call(USER.east, 'PATCH', `/accounts/${child}`, { version: v, parentAccountId: dup });
      } else {
        runWrite = () => op.run(dup);
      }

      const [rMerge, rWrite] = order === 'merge-first'
        ? await raceWithRowLock('account', dup, () => merge('account', primary, [dup]), runWrite)
        : await (async () => { const [w, m] = await raceWithRowLock('account', dup, runWrite, () => merge('account', primary, [dup])); return [m, w] as const; })();

      // Allowed outcomes: merge succeeded (no orphans on dup), or merge refused with 409 conflict (ACCOUNT_MERGE_CONFLICT / LOCK_CONFLICT), or write refused with 409/422/404.
      if (rMerge.status === 200) {
        const orphans = await countAccountOrphans(dup);
        const total = Object.values(orphans).reduce((s, n) => s + n, 0);
        assert.equal(total, 0, `${op.name} (${order}): orphans remain on merged source ${dup}: ${JSON.stringify(orphans)}, write=${rWrite.status}`);
      } else {
        assert.equal(rMerge.status, 409, `${op.name} (${order}): unexpected merge status ${rMerge.status} ${JSON.stringify(rMerge.body)}`);
        assert.ok(['ACCOUNT_MERGE_CONFLICT', 'LOCK_CONFLICT'].includes(rMerge.body.code), `${op.name} (${order}): unexpected merge code ${rMerge.body.code}`);
      }
      assert.ok([200, 201, 404, 409, 422].includes(rWrite.status), `${op.name} (${order}): unexpected write status ${rWrite.status} ${JSON.stringify(rWrite.body)}`);
    }
  }
});

test('contact merge concurrent with every contact-referencing write (incl. attachments) leaves zero orphans on merged source', async () => {
  const ops: Array<{ name: string; prepare: (account: string, dup: string) => Promise<() => Promise<{ status: number; body: any }>> }> = [
    {
      name: 'contact role create',
      prepare: async (account, dup) => {
        const deal = await newDeal(account, '関係者作成商談');
        const token = (await call(USER.east, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken;
        return () => call(USER.east, 'POST', `/deals/${deal}/contacts`, { contactId: dup, role: 'champion', isPrimary: false, contactRolesToken: token });
      },
    },
    {
      name: 'contact role update',
      prepare: async (account, dup) => {
        const deal = await newDeal(account, '関係者更新商談');
        const token = (await call(USER.east, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken;
        const created = await call(USER.east, 'POST', `/deals/${deal}/contacts`, { contactId: dup, role: 'evaluator', isPrimary: false, contactRolesToken: token });
        assert.equal(created.status, 201);
        return () => call(USER.east, 'PATCH', `/deals/${deal}/contacts/${dup}`, { role: 'decision_maker', note: '更新メモ', contactRolesToken: created.body.contactRolesToken });
      },
    },
    {
      name: 'deal primary contact create',
      prepare: async (account, dup) => () => call(USER.east, 'POST', '/deals', { accountId: account, name: '主担当商談作成', stage: 'discovery', amount: 20000, closeDate: '2027-06-30', primaryContactId: dup }),
    },
    {
      name: 'deal primary contact update',
      prepare: async (account, dup) => {
        const deal = await newDeal(account, '主担当商談更新');
        const v = (await one('select version from rock.deal where id = $1', [deal])).version;
        return () => call(USER.east, 'PATCH', `/deals/${deal}`, { version: v, primaryContactId: dup });
      },
    },
    {
      name: 'task create',
      prepare: async (_account, dup) => () => call(USER.east, 'POST', '/tasks', { title: '連絡先タスク作成', contactId: dup }),
    },
    {
      name: 'task update',
      prepare: async (_account, dup) => {
        const tId = await newTask(USER.aoki);
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        return () => call(USER.east, 'PATCH', `/tasks/${tId}`, { version: v, contactId: dup });
      },
    },
    {
      name: 'task restore',
      prepare: async (_account, dup) => {
        const tId = await newTask(USER.aoki, { contactId: dup, archived: true });
        const v = (await one('select version from rock.task where id = $1', [tId])).version;
        return () => call(USER.east, 'POST', `/tasks/${tId}/restore`, { version: v });
      },
    },
    {
      name: 'case create',
      prepare: async (account, dup) => () => call(USER.east, 'POST', '/cases', { accountId: account, contactId: dup, subject: '連絡先ケース作成' }),
    },
    {
      name: 'case update',
      prepare: async (account, dup) => {
        const csId = await newCase(account, '連絡先ケース更新');
        const v = (await one('select version from rock."case" where id = $1', [csId])).version;
        return () => call(USER.east, 'PATCH', `/cases/${csId}`, { version: v, contactId: dup });
      },
    },
    {
      name: 'lead convert',
      prepare: async (account, dup) => {
        const lId = await newLead('連絡先変換リード');
        return () => call(USER.east, 'POST', `/leads/${lId}/convert`, { accountId: account, contactId: dup, dealName: '連絡先変換商談' });
      },
    },
    {
      name: 'attachment create',
      prepare: async (_account, dup) => () => uploadAttachment(USER.east, 'contact', dup, 'ct.txt', 'hello'),
    },
  ];

  for (const op of ops) {
    for (const order of ['merge-first', 'write-first'] as const) {
      const account = await newAccount(`連絡先取引先 ${op.name} ${order}`);
      const primary = await newContact(account, `連絡先主 ${op.name}`);
      const dup = await newContact(account, `連絡先元 ${op.name}`);
      const runWrite = await op.prepare(account, dup);

      const [rMerge, rWrite] = order === 'merge-first'
        ? await raceWithRowLock('contact', dup, () => merge('contact', primary, [dup]), runWrite)
        : await (async () => { const [w, m] = await raceWithRowLock('contact', dup, runWrite, () => merge('contact', primary, [dup])); return [m, w] as const; })();

      if (rMerge.status === 200) {
        const orphans = await countContactOrphans(dup);
        const total = Object.values(orphans).reduce((s, n) => s + n, 0);
        assert.equal(total, 0, `${op.name} (${order}): orphans remain on merged contact ${dup}: ${JSON.stringify(orphans)}, write=${rWrite.status}`);
      } else {
        assert.equal(rMerge.status, 409, `${op.name} (${order}): unexpected merge status ${rMerge.status} ${JSON.stringify(rMerge.body)}`);
        assert.ok(['CONTACT_MERGE_CONFLICT', 'LOCK_CONFLICT'].includes(rMerge.body.code), `${op.name} (${order}): unexpected code ${rMerge.body.code}`);
      }
      assert.ok([200, 201, 404, 409, 422].includes(rWrite.status), `${op.name} (${order}): unexpected write status ${rWrite.status} ${JSON.stringify(rWrite.body)}`);
    }
  }
});

test('concurrent archive blocks subsequent reference attachment to archived account or contact', async () => {
  // Account archive vs deal create: explicitly verify archive blocks then deal create waits on account row lock
  // and fails with 422 after archive commits (zero deals persisted).
  const acc = await newAccount('保管競合取引先');
  const accV = (await one('select version from rock.account where id = $1', [acc])).version;
  let archAccP!: ReturnType<typeof call>;
  let createDealP!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.account where id = $1 for update', [acc]);
    archAccP = call(USER.east, 'POST', `/accounts/${acc}/archive`, { version: accV });
    await until('account archive waits on account row lock', async () => (await blockedTreeCount(pid)) >= 1);
    createDealP = call(USER.east, 'POST', '/deals', { accountId: acc, name: '保管後商談', stage: 'discovery', amount: 1000, closeDate: '2027-06-30' });
    await until('deal create waits on account row lock behind archive', async () => (await blockedTreeCount(pid)) >= 2);
  });
  const [archAcc, createDealRes] = await Promise.all([archAccP, createDealP]);
  assert.equal(archAcc.status, 200, JSON.stringify(archAcc.body));
  assert.equal(createDealRes.status, 422, JSON.stringify(createDealRes.body));
  assert.equal((await one('select count(*)::int as n from rock.deal where account_id = $1', [acc])).n, 0);

  // Contact archive vs attachment create: explicitly verify archive blocks then upload waits on contact row lock
  // and fails with 404 after archive commits (zero attachments persisted).
  const acc2 = await newAccount('保管競合取引先2');
  const ct = await newContact(acc2, '保管競合担当者');
  const ctV = (await one('select version from rock.contact where id = $1', [ct])).version;
  let archCtP!: ReturnType<typeof call>;
  let uploadP!: ReturnType<typeof uploadAttachment>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.contact where id = $1 for update', [ct]);
    archCtP = call(USER.east, 'POST', `/contacts/${ct}/archive`, { version: ctV });
    await until('contact archive waits on contact row lock', async () => (await blockedTreeCount(pid)) >= 1);
    uploadP = uploadAttachment(USER.east, 'contact', ct, 'after-archive.txt', 'data');
    await until('attachment upload waits on contact row lock behind archive', async () => (await blockedTreeCount(pid)) >= 2);
  });
  const [archCt, uploadRes] = await Promise.all([archCtP, uploadP]);
  assert.equal(archCt.status, 200, JSON.stringify(archCt.body));
  assert.equal(uploadRes.status, 404, JSON.stringify(uploadRes.body));
  assert.equal((await one("select count(*)::int as n from rock.attachment where object_type = 'contact' and object_id = $1", [ct])).n, 0);
});

test('contact merge detects same-count swapped deal and rolls back with 409 CONTACT_MERGE_CONFLICT', async () => {
  const account = await newAccount('件数同一入替検証');
  const primary = await newContact(account, '入替統合先');
  const dup = await newContact(account, '入替統合元');
  const gate = await idOf(
    "insert into rock.contact (id, tenant_id, account_id, owner_id, name) values ($1,$2,$3,$4,'待機ゲート') returning id",
    ['00000000-0000-4000-8000-000000000201', TENANT, account, USER.aoki],
  );
  // Link dealA to dup ONLY via deal_contact_role (not primary_contact_id); dealB starts unlinked.
  const dealA = await newDeal(account, '当初の商談');
  const dealB = await newDeal(account, '入替後の商談');
  const tokenA = (await call(USER.east, 'GET', `/deals/${dealA}/contacts`)).body.contactRolesToken;
  const tokenB = (await call(USER.east, 'GET', `/deals/${dealB}/contacts`)).body.contactRolesToken;
  const addA = await call(USER.east, 'POST', `/deals/${dealA}/contacts`, { contactId: dup, role: 'champion', isPrimary: false, contactRolesToken: tokenA });
  assert.equal(addA.status, 201, JSON.stringify(addA.body));

  let merged!: ReturnType<typeof merge>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.contact where id = $1 for update', [gate]);
    // Merge locks linkedDeals = {dealA} (count = 1), then blocks on gate contact.
    merged = merge('contact', primary, [gate, dup]);
    await until('merge waits on gate contact', async () => (await blockedBy(pid)).length === 1);
    // Child-row delete does not block on dealA's FOR UPDATE row lock; add dealB so linkedDeals = {dealB} (still count = 1, different ID).
    await q('delete from rock.deal_contact_role where tenant_id = $1 and deal_id = $2 and contact_id = $3', [TENANT, dealA, dup]);
    const addB = await call(USER.east, 'POST', `/deals/${dealB}/contacts`, { contactId: dup, role: 'champion', isPrimary: false, contactRolesToken: tokenB });
    assert.equal(addB.status, 201, JSON.stringify(addB.body));
  });
  const res = await merged;
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'CONTACT_MERGE_CONFLICT');
  assert.equal((await one('select archived_at from rock.contact where id = $1', [dup])).archived_at, null);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge' and object_id = $1", [primary])).n, 0);
});

test('contract from quote and contract renew are rejected with 422 when account is archived', async () => {
  const productId = await newProduct('PRA-ARCH-P1');
  const acc = await newAccount('契約拒否取引先');
  const deal = await newDeal(acc, '契約拒否商談');
  const qRes = await call(USER.east, 'POST', '/quotes', { dealId: deal, title: '見積', lines: [{ productId, quantity: 1 }] });
  assert.equal(qRes.status, 201);
  const conf = await call(USER.east, 'POST', `/quotes/${qRes.body.id}/confirm`, { version: qRes.body.version });
  assert.equal(conf.status, 200);
  const ctId = await newContract(acc, '更新拒否契約');
  const ctV = (await one('select version from rock.contract where id = $1', [ctId])).version;

  // Archive account directly in DB (simulating already-archived parent account while quote/contract exist)
  await db.write((q) => q('update rock.account set archived_at = now() where id = $1', [acc]));

  const fromQuote = await call(USER.east, 'POST', '/contracts', { fromQuoteId: qRes.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(fromQuote.status, 422, JSON.stringify(fromQuote.body));
  assert.equal(fromQuote.body.error, '指定された取引先が見つかりません。');

  const renewed = await call(USER.east, 'POST', `/contracts/${ctId}/renew`, { version: ctV });
  assert.equal(renewed.status, 422, JSON.stringify(renewed.body));
  assert.equal(renewed.body.error, '指定された取引先が見つかりません。');

  assert.equal((await one('select count(*)::int as n from rock.contract where account_id = $1', [acc])).n, 1);
});

test('CSV import >500 rows with mid-flight account archive imports surviving rows with exact counts and row numbers', async () => {
  const aliveAcc = await newAccount('CSV生存取引先');
  const doomedAcc = await newAccount('CSV途中保管取引先');
  const header = 'accountId,name,email,ownerEmail';
  const lines: string[] = [header];
  const doomedBatch2Only = await newAccount('CSV第2バッチ取引先');
  for (let i = 1; i <= 520; i++) {
    // Rows 2..521; doomedAcc at row 10 and row 510, doomedBatch2Only strictly inside batch 2 (row 515).
    const aid = (i === 9 || i === 509) ? doomedAcc : i === 514 ? doomedBatch2Only : aliveAcc;
    lines.push(`${aid},大量担当_${i},csv-bulk-${i}@example.test,aoki@rock.example`);
  }
  const csv = lines.join('\n') + '\n';

  let importPromise!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.account where id = any($1::uuid[]) order by id for update', [[doomedAcc, doomedBatch2Only]]);
    importPromise = call(USER.east, 'POST', '/imports/contacts', { csv });
    await until('CSV import waits on doomed accounts FOR KEY SHARE', async () => (await blockedBy(pid)).length >= 1);
    await q('update rock.account set archived_at = now(), version = version + 1 where id = any($1::uuid[])', [[doomedAcc, doomedBatch2Only]]);
  });
  const res = await importPromise;
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.total, 520);
  assert.equal(res.body.imported, 517);
  assert.equal(res.body.skipped, 3);
  assert.deepEqual(res.body.errors, [
    { row: 10, message: '指定された取引先が見つかりません。' },
    { row: 510, message: '指定された取引先が見つかりません。' },
    { row: 515, message: '指定された取引先が見つかりません。' },
  ]);
  assert.equal((await one('select count(*)::int as n from rock.contact where account_id = any($1::uuid[])', [[doomedAcc, doomedBatch2Only]])).n, 0);
  assert.equal((await one('select count(*)::int as n from rock.contact where account_id = $1', [aliveAcc])).n, 517);
});

test('concurrent bulk handover and account merge leave data consistent without corruption', async () => {
  const salesRole = await one('select role_id from rock.app_user where id = $1', [USER.aoki]);
  const fromUser = await idOf(
    "insert into rock.app_user (id, tenant_id, role_id, email, name, sort, active) values (gen_random_uuid(), $1, $2, 'handover-src-' || gen_random_uuid() || '@rock.example', '引継元', 90, true) returning id",
    [TENANT, salesRole.role_id],
  );
  const toUser = await idOf(
    "insert into rock.app_user (id, tenant_id, role_id, email, name, sort, active) values (gen_random_uuid(), $1, $2, 'handover-dst-' || gen_random_uuid() || '@rock.example', '引継先', 91, true) returning id",
    [TENANT, salesRole.role_id],
  );
  const primary = await newAccount('引継統合主', fromUser);
  const dup = await newAccount('引継統合元', fromUser);
  const deal = await newDeal(dup, '引継対象商談', fromUser);
  const ct = await newContact(dup, '引継対象担当者', fromUser);

  const [hoRes, mRes] = await Promise.all([
    call(USER.director, 'POST', '/admin/handover', {
      fromUserId: fromUser,
      toUserId: toUser,
      resources: ['accounts', 'contacts', 'deals'],
      includeClosed: true,
    }),
    call(USER.director, 'POST', '/duplicates/merge', {
      entity: 'account',
      primaryId: primary,
      duplicateIds: [dup],
    }),
  ]);
  assert.ok([200, 409].includes(hoRes.status), `handover: ${hoRes.status} ${JSON.stringify(hoRes.body)}`);
  assert.ok([200, 404, 409].includes(mRes.status), `merge: ${mRes.status} ${JSON.stringify(mRes.body)}`);
  if (mRes.status === 409) {
    assert.ok(['LOCK_CONFLICT', 'ACCOUNT_MERGE_CONFLICT'].includes(mRes.body.code), `unexpected merge 409 code: ${mRes.body.code}`);
  } else if (mRes.status === 404) {
    // PostgreSQL READ COMMITTED EvalPlanQual against nested-loop visible_users semi-join may drop a row whose owner_id changed mid-lock; rolls back cleanly.
    assert.equal((await one('select archived_at from rock.account where id = $1', [dup])).archived_at, null);
    assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'account.merge' and object_id = $1", [primary])).n, 0);
  }
  if (hoRes.status !== 200) {
    assert.equal(hoRes.body.code, 'LOCK_CONFLICT', `unexpected handover 409 code: ${hoRes.body.code}`);
    const hoRetry = await call(USER.director, 'POST', '/admin/handover', {
      fromUserId: fromUser,
      toUserId: toUser,
      resources: ['accounts', 'contacts', 'deals'],
      includeClosed: true,
    });
    assert.equal(hoRetry.status, 200, JSON.stringify(hoRetry.body));
  }
  if (mRes.status !== 200) {
    const mRetry = await call(USER.director, 'POST', '/duplicates/merge', {
      entity: 'account',
      primaryId: primary,
      duplicateIds: [dup],
    });
    assert.equal(mRetry.status, 200, JSON.stringify(mRetry.body));
  }
  const dAfter = await one('select account_id, owner_id from rock.deal where id = $1', [deal]);
  const cAfter = await one('select account_id, owner_id from rock.contact where id = $1', [ct]);
  assert.equal(dAfter.account_id, primary);
  assert.equal(cAfter.account_id, primary);
  assert.equal(dAfter.owner_id, toUser);
  assert.equal(cAfter.owner_id, toUser);
  assert.notEqual((await one('select archived_at from rock.account where id = $1', [dup])).archived_at, null);
  const orphans = await countAccountOrphans(dup);
  assert.equal(Object.values(orphans).reduce((s, n) => s + n, 0), 0, JSON.stringify(orphans));
});

test('deadlock (40P01) and lock_timeout (55P03) convert to 409 LOCK_CONFLICT with rollback and logged original SQLSTATE; 57014 stays 500', async () => {
  assert.equal(isLockConflictPgError({ code: '40P01' }), '40P01');
  assert.equal(isLockConflictPgError({ code: '55P03' }), '55P03');
  assert.equal(isLockConflictPgError({ code: '57014' }), null);

  const captured: Array<{ errorId?: string; context?: string; code?: string; sqlState?: string }> = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    if (args[0] === '[rock-error]' && typeof args[1] === 'string') {
      try { captured.push(JSON.parse(args[1])); } catch { /* ignore */ }
    }
    origErr(...args);
  };
  try {
    // 55P03 lock_timeout on real DB row lock
    const acc = await newAccount('時間切れ取引先');
    let caught55: any;
    await db.write(async (q) => {
      await q('select id from rock.account where id = $1 for update', [acc]);
      try {
        await runWriteWithLockConflict(db, 'TEST lock_timeout', async (q2) => {
          await q2("set local lock_timeout = '80ms'");
          await q2("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'test.tx','account',$3,'success','{}'::jsonb)", [TENANT, USER.director, acc]);
          await q2('select id from rock.account where id = $1 for update', [acc]);
        });
      } catch (e) {
        caught55 = e;
      }
    });
    assert.ok(caught55 instanceof HttpError);
    assert.equal(caught55.status, 409);
    assert.equal(caught55.code, 'LOCK_CONFLICT');
    assert.ok(caught55.errorId);
    assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'test.tx' and object_id = $1", [acc])).n, 0, 'same-tx audit must roll back');
    assert.ok(captured.some((r) => r.code === '55P03' && r.errorId === caught55.errorId), `expected 55P03 log matching ${caught55.errorId}: ${JSON.stringify(captured)}`);

    // 40P01 simulated via helper and ensuring 57014 is NOT converted
    let caught40: any;
    try {
      const wrapped = withLockConflictDb({
        ...db,
        write: async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); },
      }, 'TEST deadlock');
      await wrapped.write(async () => 'never');
    } catch (e) {
      caught40 = e;
    }
    assert.ok(caught40 instanceof HttpError);
    assert.equal(caught40.status, 409);
    assert.equal(caught40.code, 'LOCK_CONFLICT');
    assert.ok(captured.some((r) => r.code === '40P01' && r.errorId === caught40.errorId));

    // withLockConflictDb converts ONLY the first write (subsequent denial audit write passes raw error through)
    const twoWrites = withLockConflictDb({
      ...db,
      write: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); },
    }, 'TEST first-only');
    await assert.rejects(() => twoWrites.write(async () => 'first'), (err: any) => err instanceof HttpError && err.code === 'LOCK_CONFLICT');
    await assert.rejects(() => twoWrites.write(async () => 'second'), (err: any) => !(err instanceof HttpError) && err?.code === '55P03');

    // 57014 statement_timeout must NOT be converted to LOCK_CONFLICT
    let caught57: any;
    try {
      await runWriteWithLockConflict(db, 'TEST statement_timeout', async (q2) => {
        await q2("set local statement_timeout = '50ms'");
        await q2('select pg_sleep(1)');
      });
    } catch (e) {
      caught57 = e;
    }
    assert.equal(caught57 instanceof HttpError, false);
    assert.equal(caught57?.code, '57014');
  } finally {
    console.error = origErr;
  }
});

test('Public API LOCK_CONFLICT keeps pre-audit and succeeds on same Idempotency-Key retry; replay and keyless unchanged', async () => {
  const token = await issuePublicApiToken(USER.east, ['api:read', 'api:write']);
  const acc = await newAccount('PublicAPI競合取引先');
  const deal = await newDeal(acc, 'PublicAPI競合商談');
  const dealV = (await one('select version from rock.deal where id = $1', [deal])).version;
  const auth = { authorization: `Bearer ${token}` };

  // Replay after success
  const keyOk = `idem-ok-${randomUUID()}`;
  const ok1 = await call(null, 'POST', '/v1/deals', { accountId: acc, name: '冪等成功商談', stage: 'discovery', amount: 1000, closeDate: '2027-06-30' }, { ...auth, 'Idempotency-Key': keyOk });
  assert.equal(ok1.status, 201, JSON.stringify(ok1.body));
  const ok2 = await call(null, 'POST', '/v1/deals', { accountId: acc, name: '冪等成功商談', stage: 'discovery', amount: 1000, closeDate: '2027-06-30' }, { ...auth, 'Idempotency-Key': keyOk });
  assert.equal(ok2.status, 201);
  assert.equal(ok2.body.id, ok1.body.id);

  // Keyless request works unchanged
  const keyless = await call(null, 'POST', '/v1/deals', { accountId: acc, name: 'キーなし商談', stage: 'discovery', amount: 500, closeDate: '2027-06-30' }, auth);
  assert.equal(keyless.status, 201);

  // Pre-reservation conflict on the SAME key returns 409 IDEMPOTENCY_IN_PROGRESS (NOT LOCK_CONFLICT) or waits then replays.
  const keyRace = `idem-race-${randomUUID()}`;
  const preAuditBefore = (await one("select count(*)::int as n from rock.audit_event where action = 'public_api.request'")).n;
  // createApp uses db.app for HTTP requests; patch db.app.write to inject 55P03 inside the reserved tx vs pre-reservation!
  const baseAppDb = db.app!;
  const fakeDb55AfterReserve = {
    ...db,
    app: {
      ...baseAppDb,
      write: async (fn: any) => {
        let called = false;
        return baseAppDb.write(async (q) => {
          const wrappedQ = async (sql: string, params?: unknown[]) => {
            const res = await q(sql, params);
            if (sql.includes('insert into rock.api_idempotency_key')) called = true;
            if (called && sql.includes('insert into rock.deal')) {
              throw Object.assign(new Error('lock timeout'), { code: '55P03' });
            }
            return res;
          };
          return fn(wrappedQ);
        });
      },
    },
  } as typeof db;
  const appAfter = createApp(fakeDb55AfterReserve);
  const rAfter = await appAfter.request('/api/v1/deals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, 'Idempotency-Key': keyRace },
    body: JSON.stringify({ accountId: acc, name: '予約後競合商談', stage: 'discovery', amount: 1200, closeDate: '2027-06-30' }),
  });
  const afterBody = await rAfter.json() as any;
  assert.equal(rAfter.status, 409, JSON.stringify(afterBody));
  assert.equal(afterBody.code, 'LOCK_CONFLICT');
  const preAuditAfter = (await one("select count(*)::int as n from rock.audit_event where action = 'public_api.request'")).n;
  assert.equal(preAuditAfter, preAuditBefore + 1, 'pre-audit must persist even on LOCK_CONFLICT');
  // Retry same Idempotency-Key on normal app succeeds because reservation rolled back!
  const rRetry = await call(null, 'POST', '/v1/deals', { accountId: acc, name: '予約後競合商談', stage: 'discovery', amount: 1200, closeDate: '2027-06-30' }, { ...auth, 'Idempotency-Key': keyRace });
  assert.equal(rRetry.status, 201, JSON.stringify(rRetry.body));

  // Pre-reservation 55P03 must NOT become LOCK_CONFLICT (stays 500)
  const fakeDb55BeforeReserve = {
    ...db,
    app: {
      ...baseAppDb,
      write: async (fn: any) => baseAppDb.write(async (q) => {
        const wrappedQ = async (sql: string, params?: unknown[]) => {
          if (sql.includes('delete from rock.api_idempotency_key')) {
            throw Object.assign(new Error('pre-reserve lock timeout'), { code: '55P03' });
          }
          return q(sql, params);
        };
        return fn(wrappedQ);
      }),
    },
  } as typeof db;
  const appBefore = createApp(fakeDb55BeforeReserve);
  const rBefore = await appBefore.request('/api/v1/deals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, 'Idempotency-Key': `idem-pre-${randomUUID()}` },
    body: JSON.stringify({ accountId: acc, name: '予約前競合商談', stage: 'discovery', amount: 900, closeDate: '2027-06-30' }),
  });
  assert.equal(rBefore.status, 500);
  const beforeBody = await rBefore.json() as any;
  assert.notEqual(beforeBody.code, 'LOCK_CONFLICT');

  // Keyless 55P03 on PATCH stays 500 (not converted in withIdempotency without key)
  const fakeDbKeyless = {
    ...db,
    app: {
      ...baseAppDb,
      write: async (fn: any) => baseAppDb.write(async (q) => {
        const wrappedQ = async (sql: string, params?: unknown[]) => {
          if (sql.includes('from rock.deal') && sql.includes('for update')) {
            throw Object.assign(new Error('keyless lock timeout'), { code: '55P03' });
          }
          return q(sql, params);
        };
        return fn(wrappedQ);
      }),
    },
  } as typeof db;
  const appKeyless = createApp(fakeDbKeyless);
  const rKeyless = await appKeyless.request(`/api/v1/deals/${deal}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ version: dealV, name: 'キーなし更新' }),
  });
  assert.equal(rKeyless.status, 500);

  // Pre-audit 55P03 must NOT become LOCK_CONFLICT (stays 500)
  const fakeDbPreAudit = {
    ...db,
    app: {
      ...baseAppDb,
      write: async (fn: any) => baseAppDb.write(async (q) => {
        const wrappedQ = async (sql: string, params?: unknown[]) => {
          if (sql.includes('insert into rock.audit_event')) {
            throw Object.assign(new Error('pre-audit lock timeout'), { code: '55P03' });
          }
          return q(sql, params);
        };
        return fn(wrappedQ);
      }),
    },
  } as typeof db;
  const appPreAudit = createApp(fakeDbPreAudit);
  const rPreAudit = await appPreAudit.request('/api/v1/deals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, 'Idempotency-Key': keyOk },
    body: JSON.stringify({ accountId: acc, name: '冪等成功商談', stage: 'discovery', amount: 1000, closeDate: '2027-06-30' }),
  });
  assert.equal(rPreAudit.status, 500);
  assert.notEqual(((await rPreAudit.json()) as any)?.code, 'LOCK_CONFLICT');

  // Replay read 55P03 (after idempotency replay hit) must NOT become LOCK_CONFLICT (stays 500)
  const fakeDbReplay = {
    ...db,
    app: {
      ...baseAppDb,
      read: async (fn: any) => baseAppDb.read(async (q) => {
        const wrappedQ = async (sql: string, params?: unknown[]) => {
          if (sql.includes('from rock.deal')) {
            throw Object.assign(new Error('replay read lock timeout'), { code: '55P03' });
          }
          return q(sql, params);
        };
        return fn(wrappedQ);
      }),
    },
  } as typeof db;
  const appReplay = createApp(fakeDbReplay);
  const rReplay = await appReplay.request('/api/v1/deals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, 'Idempotency-Key': keyOk },
    body: JSON.stringify({ accountId: acc, name: '冪等成功商談', stage: 'discovery', amount: 1000, closeDate: '2027-06-30' }),
  });
  assert.equal(rReplay.status, 500);
  assert.notEqual(((await rReplay.json()) as any)?.code, 'LOCK_CONFLICT');
});

test('attachment LOCK_CONFLICT converts only DB insert tx, cleans up orphan file, and leaves storage.put failure unchanged', async () => {
  const acc = await newAccount('添付競合取引先');
  deletedKeys.length = 0;

  // 1) storage.put failure stays 500 even if the thrown error carries SQLSTATE 55P03
  putHook = async () => { throw Object.assign(new Error('storage boom'), { code: '55P03' }); };
  try {
    const rPut = await uploadAttachment(USER.east, 'account', acc, 'boom.txt', 'data');
    assert.equal(rPut.status, 500);
    assert.notEqual(rPut.body?.code, 'LOCK_CONFLICT');
  } finally {
    putHook = undefined;
  }

  // 2) DB insert tx 55P03 becomes 409 LOCK_CONFLICT and cleans up uploaded file
  const fakeAttachDb = {
    ...db,
    app: {
      ...db.app!,
      write: async () => { throw Object.assign(new Error('insert lock timeout'), { code: '55P03' }); },
    },
  } as typeof db;
  const appAttach = createApp(fakeAttachDb);
  const form = new FormData();
  form.set('objectType', 'account');
  form.set('objectId', acc);
  form.set('file', new File(['hello'], 'clean.txt', { type: 'text/plain' }));
  const rIns = await appAttach.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': USER.east },
    body: form,
  });
  const body = await rIns.json() as any;
  assert.equal(rIns.status, 409);
  assert.equal(body.code, 'LOCK_CONFLICT');
  assert.equal(deletedKeys.length, 1, 'orphan file must be cleaned up on DB LOCK_CONFLICT');
});

test('non-designated quote approval withdraw keeps delivery failure outside LOCK_CONFLICT', async () => {
  const productId = await newProduct('PRA-WD-P1');
  const acc = await newAccount('見積取下非対象');
  const deal = await newDeal(acc, '見積取下商談');
  const qRes = await call(USER.aoki, 'POST', '/quotes', { dealId: deal, title: '取下見積', lines: [{ productId, quantity: 1, unitPrice: 5000 }] });
  assert.equal(qRes.status, 201, JSON.stringify(qRes.body));
  const reqRes = await call(USER.aoki, 'POST', `/quotes/${qRes.body.id}/submit`, { version: qRes.body.version });
  assert.equal(reqRes.status, 200, JSON.stringify(reqRes.body));
  const vBefore = Number(reqRes.body.version);
  // Inject draflow delivery row so withdraw calls executeDraflowDelivery after committing withdraw.
  const apRow = await one('select id from rock.quote_approval where quote_id = $1 order by updated_at desc limit 1', [qRes.body.id]);
  await db.write((q) => q("update rock.quote_approval set engine = 'draflow', run_id = 'run-test-wd' where id = $1", [apRow.id]));

  let deliveryLockInjected = false;
  const fakeWithdrawDb = {
    ...db,
    app: {
      ...db.app!,
      write: async (fn: any) => db.app!.write(async (q) => {
        const wrappedQ = async (sql: string, params?: unknown[]) => {
          if (sql.includes('rock.quote_approval_delivery') && sql.includes('for update')) {
            deliveryLockInjected = true;
            throw Object.assign(new Error('delivery lock timeout'), { code: '55P03' });
          }
          return q(sql, params);
        };
        return fn(wrappedQ);
      }),
    },
  } as typeof db;
  const appWd = createApp(fakeWithdrawDb);
  const res = await appWd.request(`/api/quotes/${qRes.body.id}/withdraw`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: JSON.stringify({ version: vBefore }),
  });
  assert.equal(deliveryLockInjected, true, 'delivery lock_timeout 55P03 must actually have been injected');
  assert.equal(res.status, 500, 'non-designated quote withdraw delivery failure must NOT convert to 409 LOCK_CONFLICT');
  const qAfter = await one('select status from rock.quote where id = $1', [qRes.body.id]);
  assert.equal(qAfter.status, 'draft', 'quote withdraw must have committed');
});

test('merge orphan inspection CLI separates archived co-merged parent refs, detects restore anomalies, rejects invalid snapshots/aliases, and prints allowlisted counts only', async () => {
  // Co-merged archived parent ref: upper & lower merged into primary together in ONE account.merge audit; both remain archived.
  const primary = await newAccount('点検検証 主');
  const upper = await newAccount('点検検証 上位');
  const lower = await newAccount('点検検証 下位', USER.aoki, upper);
  const m = await merge('account', primary, [upper, lower]);
  assert.equal(m.status, 200, JSON.stringify(m.body));

  const cfg = { host: '127.0.0.1', port: 55440, database: DB };
  const snap1 = await inspectMergeOrphans(db.app!, cfg);
  assert.equal(snap1.verified, true, JSON.stringify(snap1.failedTenants));
  assert.ok(snap1.perTenant[0].normalParentRefs >= 1, 'co-merged archived parent ref must be reported separately');
  assert.equal(snap1.normalParentRefKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), true);
  assert.equal(snap1.orphanRefKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), false);

  // Standalone runs (no baseline comparison) must reject mismatched or invalid configured connection metadata.
  const snapWrongDb = await inspectMergeOrphans(db.app!, { host: '127.0.0.1', port: 55440, database: 'wrong_db_name' });
  assert.equal(snapWrongDb.verified, false);
  assert.equal(snapWrongDb.status, 'unverified');
  const repWrongDb = buildPublicReport(snapWrongDb);
  assert.equal(repWrongDb.verified, false);
  assert.equal(repWrongDb.status, 'unverified');
  assert.ok(repWrongDb.reasons.includes('connection_mismatch'));

  const snapInvalidCfg = await inspectMergeOrphans(db.app!, { host: '', port: 0, database: '' });
  assert.equal(snapInvalidCfg.verified, false);
  assert.equal(snapInvalidCfg.status, 'unverified');
  const repInvalidCfg = buildPublicReport(snapInvalidCfg);
  assert.equal(repInvalidCfg.verified, false);
  assert.equal(repInvalidCfg.status, 'unverified');
  assert.ok(repInvalidCfg.reasons.includes('connection_mismatch'));

  // Injected env must flow through to openAppDb (connecting to unreachable port 59999 instead of process.env port 55440).
  const repInjectedEnv = await runMergeOrphanInspectCli([], {
    ROCK_DB: DB,
    ROCK_APP_URL: `postgres://127.0.0.1:59999/${DB}`,
  });
  assert.equal(repInjectedEnv.verified, false);
  assert.equal(repInjectedEnv.status, 'unverified');
  assert.ok(repInjectedEnv.reasons.includes('db_meta_failed'));
  assert.equal(repInjectedEnv.reasons.includes('connection_mismatch'), false);

  // Real CLI run on clean DB exits 0 with verified: true and allowlisted counts only.
  const dirClean = mkdtempSync(join(tmpdir(), 'rock-pra-cli-clean-'));
  const cliPath = fileURLToPath(new URL('../src/merge-orphan-inspect-cli.ts', import.meta.url));
  try {
    const cleanFile = join(dirClean, 'clean.json');
    const cleanRun = spawnSync(process.execPath, [cliPath, '--write-snapshot', cleanFile], {
      env: { ...process.env, ROCK_DB: DB },
      encoding: 'utf8',
    });
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    const parsedClean = JSON.parse(cleanRun.stdout);
    assert.equal(parsedClean.verified, true);
    assert.equal(cleanRun.stdout.includes(TENANT.toLowerCase()), false);
    assert.equal('connection' in parsedClean, false);
  } finally {
    rmSync(dirClean, { recursive: true, force: true });
  }

  // Restore ONLY lower (child) -> must NOT stay normalParentRefs; must be flagged as anomaly.
  await db.write((q) => q('update rock.account set archived_at = null where id = $1', [lower]));
  const snapChild = await inspectMergeOrphans(db.app!, cfg);
  assert.equal(snapChild.normalParentRefKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), false);
  assert.equal(snapChild.restoredParentRefAnomalyKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), true);

  // Restore ONLY upper (parent) -> also flagged as anomaly, not normalParentRefs.
  await db.write(async (q) => {
    await q('update rock.account set archived_at = now() where id = $1', [lower]);
    await q('update rock.account set archived_at = null where id = $1', [upper]);
  });
  const snapParent = await inspectMergeOrphans(db.app!, cfg);
  assert.equal(snapParent.normalParentRefKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), false);
  assert.equal(snapParent.restoredParentRefAnomalyKeys.some((k) => k.includes(`${lower}|parent_account_id|${upper}`)), true);

  // Restore archived state.
  await db.write((q) => q('update rock.account set archived_at = now() where id = $1', [upper]));

  // Add archived lead orphans referencing merged account and merged contact, plus uncheckable audits.
  const mergedCt = await newContact(primary, 'リード孤児担当');
  await db.write(async (q) => {
    await q('update rock.contact set archived_at = now(), version = version + 1 where id = $1', [mergedCt]);
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: [mergedCt] })],
    );
    await q(
      "insert into rock.lead (tenant_id, owner_id, company_name, converted_account_id, converted_contact_id, status, archived_at) values ($1,$2,'孤児リード',$3,$4,'converted',now())",
      [TENANT, USER.aoki, upper, mergedCt],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: 'not-an-array' })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: null })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: ['not-a-uuid'] })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: [] })],
    );
  });
  const snapWithBad = await inspectMergeOrphans(db.app!, cfg);
  assert.equal(snapWithBad.verified, false, 'uncheckable audits (incl. empty mergedIds[]) must make snapshot unverified');
  assert.ok(snapWithBad.perTenant[0].uncheckableAudits >= 3);
  assert.ok(snapWithBad.perTenant[0].uncheckableEntries >= 1);
  assert.equal(snapWithBad.orphanRefKeys.some((k) => k.includes('|lead|') && k.includes(`|converted_account_id|${upper}`)), true);
  assert.equal(snapWithBad.orphanRefKeys.some((k) => k.includes('|lead|') && k.includes(`|converted_contact_id|${mergedCt}`)), true);

  // Single-tenant failure -> verified: false, newCount: null.
  const snapFail = await inspectMergeOrphans(db.app!, cfg, { failTenantIds: new Set([TENANT.toLowerCase()]) });
  assert.equal(snapFail.verified, false);
  assert.equal(snapFail.status, 'unverified');
  const diffFail = compareSnapshots(snap1, snapFail);
  assert.equal(diffFail.verified, false);
  assert.equal(diffFail.newCount, null);

  // Invalid or contradictory comparison snapshots -> baseline_invalid, unverified, null counts, no arbitrary timestamp echo.
  const reportObj = buildPublicReport(snap1);
  const badMarker = 'UNTRUSTED_TIMESTAMP_MARKER';
  const tLow = TENANT.toLowerCase();
  const secondTenant = randomUUID().toLowerCase();
  const invalidBases: unknown[] = [
    { ...snap1, schemaVersion: 2 },
    reportObj,
    null,
    { ...snap1, perTenant: [null] },
    { ...snap1, verified: true, status: 'verified', perTenant: [{ ...snap1.perTenant[0], uncheckableAudits: 1 }] },
    { ...snap1, verified: true, status: 'verified', failedTenants: [{ tenantId: tLow, reason: 'x' }], inspectedTenantCount: 0, perTenant: [] },
    { ...snap1, orphanRefKeys: ['not-a-valid-key'], perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1 }] },
    { ...snap1, inspectedAt: badMarker },
    // Per-tenant mismatch (key assigned to wrong tenant)
    {
      ...snap1,
      tenants: [tLow, secondTenant],
      listedTenantCount: 2,
      inspectedTenantCount: 2,
      orphanRefKeys: [`${secondTenant}|deal|${randomUUID()}|account_id|${upper}`],
      perTenant: [
        { ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1 },
        { tenantId: secondTenant, orphanRefs: {}, orphanTotal: 0, normalParentRefs: 0, restoredMergedAccounts: 0, restoredMergedContacts: 0, restoredParentRefAnomalies: 0, uncheckableAudits: 0, uncheckableEntries: 0 },
      ],
    },
    // Per-table mismatch (key says task, perTenant says deal)
    {
      ...snap1,
      orphanRefKeys: [`${tLow}|task|${randomUUID()}|account_id|${upper}`],
      perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1 }],
    },
    // Uppercase record UUID in ref key
    {
      ...snap1,
      orphanRefKeys: [`${tLow}|deal|${randomUUID().toUpperCase()}|account_id|${upper}`],
      perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1 }],
    },
    // Invalid column name for table
    {
      ...snap1,
      orphanRefKeys: [`${tLow}|deal|${randomUUID()}|nonexistent_col|${upper}`],
      perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1 }],
    },
    // Prototype-inherited table name must return baseline_invalid (never throw)
    {
      ...snap1,
      orphanRefKeys: [`${tLow}|toString|${randomUUID()}|account_id|${upper}`],
      perTenant: [{ ...snap1.perTenant[0], orphanRefs: { toString: 1 }, orphanTotal: 1 }],
    },
    // Cross-category duplicate source key (same parent account in both orphan and normalParent)
    (() => {
      const childId = randomUUID();
      const parentId = randomUUID();
      const dupKey = `${tLow}|account|${childId}|parent_account_id|${parentId}`;
      return {
        ...snap1,
        orphanRefKeys: [dupKey],
        normalParentRefKeys: [dupKey],
        perTenant: [{ ...snap1.perTenant[0], orphanRefs: { account: 1 }, orphanTotal: 1, normalParentRefs: 1 }],
      };
    })(),
    // Same source column pointing to two different target IDs in one snapshot
    (() => {
      const dealId = randomUUID();
      const k1 = `${tLow}|deal|${dealId}|account_id|${randomUUID()}`;
      const k2 = `${tLow}|deal|${dealId}|account_id|${randomUUID()}`;
      return {
        ...snap1,
        orphanRefKeys: [k1, k2].sort(),
        perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 2 }, orphanTotal: 2 }],
      };
    })(),
    // Restored merged account cannot also be an orphan target
    (() => {
      const restoredAcc = randomUUID();
      return {
        ...snap1,
        orphanRefKeys: [`${tLow}|deal|${randomUUID()}|account_id|${restoredAcc}`],
        restoredMergedAccountKeys: [`${tLow}|account|${restoredAcc}|archived_at|${restoredAcc}`],
        perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 1 }, orphanTotal: 1, restoredMergedAccounts: 1 }],
      };
    })(),
    // Restored child account cannot appear in normalParentRefKeys
    (() => {
      const childAcc = randomUUID();
      const parentAcc = randomUUID();
      return {
        ...snap1,
        normalParentRefKeys: [`${tLow}|account|${childAcc}|parent_account_id|${parentAcc}`],
        restoredMergedAccountKeys: [`${tLow}|account|${childAcc}|archived_at|${childAcc}`],
        perTenant: [{ ...snap1.perTenant[0], normalParentRefs: 1, restoredMergedAccounts: 1 }],
      };
    })(),
    // restoredParentRefAnomalyKeys requires at least one side to be in restoredMergedAccountKeys
    (() => {
      const childAcc = randomUUID();
      const parentAcc = randomUUID();
      return {
        ...snap1,
        restoredParentRefAnomalyKeys: [`${tLow}|account|${childAcc}|parent_account_id|${parentAcc}`],
        restoredMergedAccountKeys: [],
        perTenant: [{ ...snap1.perTenant[0], restoredParentRefAnomalies: 1, restoredMergedAccounts: 0 }],
      };
    })(),
    // Restored child account cannot appear in orphanRefKeys for account.parent_account_id
    (() => {
      const childAcc = randomUUID();
      const parentAcc = randomUUID();
      return {
        ...snap1,
        orphanRefKeys: [`${tLow}|account|${childAcc}|parent_account_id|${parentAcc}`],
        restoredMergedAccountKeys: [`${tLow}|account|${childAcc}|archived_at|${childAcc}`],
        perTenant: [{ ...snap1.perTenant[0], orphanRefs: { account: 1 }, orphanTotal: 1, restoredMergedAccounts: 1 }],
      };
    })(),
    // Missing connection.configured must return baseline_invalid
    { ...snap1, connection: { db: snap1.connection.db } },
    // Mismatched configured database name vs measured DB identity must return baseline_invalid when verified
    { ...snap1, verified: true, status: 'verified', connection: { ...snap1.connection, configured: { ...snap1.connection.configured, database: 'other_db' } } },
  ];
  for (const invalidBase of invalidBases) {
    const diffBad = compareSnapshots(invalidBase, snap1);
    assert.equal(diffBad.verified, false);
    assert.equal(diffBad.newCount, null);
    assert.ok(diffBad.reasons.includes('baseline_invalid'));
    const pub = buildPublicReport(snap1, diffBad);
    assert.equal(JSON.stringify(pub).includes(badMarker), false);
  }

  // Connection mismatch (DB OID or configured host/port) -> verified: false, newCount: null.
  const snapOtherDb: OrphanSnapshot = {
    ...snap1,
    connection: { ...snap1.connection, db: { ...snap1.connection.db!, oid: '999999' } },
  };
  const diffConn = compareSnapshots(snap1, snapOtherDb);
  assert.equal(diffConn.verified, false);
  assert.equal(diffConn.connectionMatch, false);
  assert.equal(diffConn.newCount, null);

  const snapOtherHost: OrphanSnapshot = {
    ...snap1,
    connection: { ...snap1.connection, configured: { ...snap1.connection.configured, host: 'other.internal', port: 5433 } },
  };
  const diffHost = compareSnapshots(snap1, snapOtherHost);
  assert.equal(diffHost.verified, false);
  assert.equal(diffHost.connectionMatch, false);
  assert.equal(diffHost.newCount, null);

  // Tenant scope mismatch -> verified: false, newCount: null.
  const snapOtherTenant: OrphanSnapshot = { ...snap1, tenants: [...snap1.tenants, randomUUID()] };
  const diffTenant = compareSnapshots(snap1, snapOtherTenant);
  assert.equal(diffTenant.verified, false);
  assert.equal(diffTenant.tenantScopeMatch, false);
  assert.equal(diffTenant.newCount, null);

  // Set diff separates existing / new / resolved using valid 5-part keys and consistent perTenant sums.
  const kExisting = `${tLow}|deal|${randomUUID()}|account_id|${upper}`;
  const kResolved = `${tLow}|deal|${randomUUID()}|account_id|${upper}`;
  const kNew = `${tLow}|deal|${randomUUID()}|account_id|${upper}`;
  const fakeBase: OrphanSnapshot = {
    ...snap1,
    verified: true,
    status: 'verified',
    orphanRefKeys: [kExisting, kResolved].sort(),
    perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 2 }, orphanTotal: 2 }],
  };
  const fakeCur: OrphanSnapshot = {
    ...snap1,
    verified: true,
    status: 'verified',
    orphanRefKeys: [kExisting, kNew].sort(),
    perTenant: [{ ...snap1.perTenant[0], orphanRefs: { deal: 2 }, orphanTotal: 2 }],
  };
  const diffOk = compareSnapshots(fakeBase, fakeCur);
  assert.equal(diffOk.verified, true);
  assert.deepEqual([diffOk.existingCount, diffOk.newCount, diffOk.resolvedCount], [1, 1, 1]);

  // Public report is strictly allowlisted counts/status/reason codes only (no tenant IDs, DB OID, host, raw errors, or ref keys).
  const report = buildPublicReport(snapFail, diffFail);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(TENANT.toLowerCase()), false);
  assert.equal(serialized.includes(snap1.connection.db!.oid), false);
  assert.equal(serialized.includes('127.0.0.1'), false);
  assert.equal(serialized.includes('injected_tenant_failure'), false);
  assert.equal('tenants' in report, false);
  assert.equal('perTenant' in report, false);
  assert.equal('connection' in report, false);
  assert.equal('failedTenants' in report, false);
  assert.equal('orphanRefKeys' in report, false);

  // CLI subprocess rejects same path, symlink alias path, and empty option values without overwriting baseline, and exits non-zero when unverified.
  const dir = mkdtempSync(join(tmpdir(), 'rock-pra-cli-'));
  try {
    const baseFile = join(dir, 'baseline.json');
    const sentinel = JSON.stringify({ sentinel: true });
    writeFileSync(baseFile, sentinel, 'utf8');
    const linkDir = join(dir, 'alias-dir');
    symlinkSync(dir, linkDir);
    const aliasFile = join(linkDir, 'baseline.json');

    const samePathRes = spawnSync(process.execPath, [cliPath, '--write-snapshot', baseFile, '--compare-with', baseFile], {
      env: { ...process.env, ROCK_DB: DB },
      encoding: 'utf8',
    });
    assert.notEqual(samePathRes.status, 0);
    assert.equal(readFileSync(baseFile, 'utf8'), sentinel, 'same-path invocation must not overwrite baseline');

    const aliasRes = spawnSync(process.execPath, [cliPath, '--write-snapshot', aliasFile, '--compare-with', baseFile], {
      env: { ...process.env, ROCK_DB: DB },
      encoding: 'utf8',
    });
    assert.notEqual(aliasRes.status, 0);
    assert.equal(readFileSync(baseFile, 'utf8'), sentinel, 'symlink alias invocation must not overwrite baseline');

    // Portable hard-link alias check (works on both Linux CI and macOS)
    const hardLinkFile = join(dir, 'hardlink-baseline.json');
    linkSync(baseFile, hardLinkFile);
    const hardLinkRes = spawnSync(process.execPath, [cliPath, '--write-snapshot', hardLinkFile, '--compare-with', baseFile], {
      env: { ...process.env, ROCK_DB: DB },
      encoding: 'utf8',
    });
    assert.notEqual(hardLinkRes.status, 0);
    assert.match(hardLinkRes.stderr, /同じパスは指定できません/);
    assert.equal(hardLinkRes.stdout, '');
    assert.equal(readFileSync(baseFile, 'utf8'), sentinel, 'hard-link alias must not overwrite baseline');

    // Case-variant path check only when the filesystem resolves it to the same inode (e.g., macOS APFS)
    const upperAliasFile = join(dir, 'BASELINE.JSON');
    if (existsSync(upperAliasFile)) {
      const sa = statSync(baseFile);
      const sb = statSync(upperAliasFile);
      if (sa.dev === sb.dev && sa.ino === sb.ino) {
        const caseRes = spawnSync(process.execPath, [cliPath, '--write-snapshot', upperAliasFile, '--compare-with', baseFile], {
          env: { ...process.env, ROCK_DB: DB },
          encoding: 'utf8',
        });
        assert.notEqual(caseRes.status, 0);
        assert.match(caseRes.stderr, /同じパスは指定できません/);
        assert.equal(caseRes.stdout, '');
        assert.equal(readFileSync(baseFile, 'utf8'), sentinel, 'case-variant path must not overwrite baseline');
      }
    }

    // Empty option values and missing value before another option must fail with argument error and empty stdout
    for (const badArgs of [['--compare-with='], ['--compare-with', ''], ['--write-snapshot='], ['--write-snapshot', '--compare-with=' + baseFile]]) {
      const emptyRes = spawnSync(process.execPath, [cliPath, ...badArgs], {
        env: { ...process.env, ROCK_DB: DB },
        encoding: 'utf8',
      });
      assert.notEqual(emptyRes.status, 0, `expected non-zero exit for ${JSON.stringify(badArgs)}`);
      assert.match(emptyRes.stderr, /値を指定してください/, `expected arg error for ${JSON.stringify(badArgs)}: ${emptyRes.stderr}`);
      assert.equal(emptyRes.stdout, '', `expected empty stdout for ${JSON.stringify(badArgs)}`);
      assert.equal(readFileSync(baseFile, 'utf8'), sentinel);
    }

    // Real CLI run prints allowlisted counts-only JSON and exits non-zero because uncheckable audits exist.
    const outFile = join(dir, 'out.json');
    const runRes = spawnSync(process.execPath, [cliPath, '--write-snapshot', outFile], {
      env: { ...process.env, ROCK_DB: DB },
      encoding: 'utf8',
    });
    assert.equal(runRes.status, 1, runRes.stderr);
    const parsedOut = JSON.parse(runRes.stdout);
    assert.equal(parsedOut.verified, false);
    assert.ok(parsedOut.reasons.includes('uncheckable_audit_entries'));
    assert.equal(runRes.stdout.includes(TENANT.toLowerCase()), false);
    assert.equal('connection' in parsedOut, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uppercase/lowercase UUID merge and restore rejection (incl. malformed audit detail JSON)', async () => {
  const primary = await newAccount('大小UUID主');
  const dup = await newAccount('大小UUID元');
  const merged = await call(USER.east, 'POST', '/duplicates/merge', {
    entity: 'account',
    primaryId: primary.toUpperCase(),
    duplicateIds: [dup.toUpperCase()],
  });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const dupV = (await one('select version from rock.account where id = $1', [dup])).version;
  for (const id of [dup.toLowerCase(), dup.toUpperCase()]) {
    const r = await call(USER.east, 'POST', `/accounts/${id}/restore`, { version: dupV });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /統合済み/);
  }

  // Existing audits containing non-array mergedIds, null, invalid UUID string, and uppercase UUID mixed with junk
  const acc2 = await newAccount('監査大文字取引先');
  const ct = await newContact(acc2, '監査大文字担当');
  const ctOk = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, archived_at) values ($1,$2,$3,'通常保管担当',now()) returning id", [TENANT, acc2, USER.aoki]);
  await db.write(async (q) => {
    await q('update rock.contact set archived_at = now(), version = version + 1 where id = $1', [ct]);
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: 'not-an-array' })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: null })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'contact.merge','contact',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: ['not-a-uuid', ct.toUpperCase()] })],
    );
  });
  const ctV = (await one('select version from rock.contact where id = $1', [ct])).version;
  const refused = await call(USER.east, 'POST', `/contacts/${ct.toLowerCase()}/restore`, { version: ctV });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /統合済み/);
  // Unmerged archived contact still restores cleanly despite malformed audits existing
  const ctOkV = (await one('select version from rock.contact where id = $1', [ctOk])).version;
  const restoredOk = await call(USER.east, 'POST', `/contacts/${ctOk}/restore`, { version: ctOkV });
  assert.equal(restoredOk.status, 200, JSON.stringify(restoredOk.body));

  // Lead merge restore rejection also compares UUIDs case-insensitively and tolerates malformed audits
  const mergedLead = await idOf("insert into rock.lead (tenant_id, owner_id, company_name, status, archived_at) values ($1,$2,'統合済みリード','new',now()) returning id", [TENANT, USER.aoki]);
  const unmergedLead = await idOf("insert into rock.lead (tenant_id, owner_id, company_name, status, archived_at) values ($1,$2,'通常保管リード','new',now()) returning id", [TENANT, USER.aoki]);
  await db.write(async (q) => {
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'lead.merge','lead',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: 'not-an-array' })],
    );
    await q(
      "insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'lead.merge','lead',$3,'success',$4::jsonb)",
      [TENANT, USER.east, randomUUID(), JSON.stringify({ mergedIds: ['bad-id', mergedLead.toUpperCase()] })],
    );
  });
  const mlV = (await one('select version from rock.lead where id = $1', [mergedLead])).version;
  const refusedLead = await call(USER.east, 'POST', `/leads/${mergedLead.toLowerCase()}/restore`, { version: mlV });
  assert.equal(refusedLead.status, 409, JSON.stringify(refusedLead.body));
  assert.match(refusedLead.body.error, /統合済み/);
  const ulV = (await one('select version from rock.lead where id = $1', [unmergedLead])).version;
  const okLead = await call(USER.east, 'POST', `/leads/${unmergedLead}/restore`, { version: ulV });
  assert.equal(okLead.status, 200, JSON.stringify(okLead.body));
});

test('hidden and archived contact error responses remain unchanged', async () => {
  const acc = await newAccount('不可視確認取引先', USER.koyanagi);
  const hiddenCt = await newContact(acc, '不可視担当者', USER.koyanagi);
  const archivedCt = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, archived_at) values ($1,$2,$3,'保管担当者',now()) returning id", [TENANT, acc, USER.aoki]);
  const deal = await newDeal(acc, '不可視商談', USER.aoki);

  const token = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken;
  for (const cid of [hiddenCt, archivedCt]) {
    assert.equal((await call(USER.aoki, 'GET', `/contacts/${cid}`)).status, 404);
    assert.equal((await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: cid, role: 'champion', contactRolesToken: token })).status, 404);
    assert.equal((await call(USER.aoki, 'POST', '/tasks', { title: '不可視リンク', contactId: cid })).status, 422);
    assert.equal((await call(USER.aoki, 'POST', '/cases', { accountId: acc, contactId: cid, subject: '不可視ケース' })).status, 422);
  }
});

test('different-owner contact merge transfers role, note, and attachment visibility to the surviving contact owner', async () => {
  const acc = await newAccount('異所有者統合取引先', USER.aoki);
  // East sees both aoki and endo? Check seed: aoki (east team), koyanagi (west team). Director sees both.
  const primary = await newContact(acc, '異所有者統合先', USER.aoki);
  const dup = await newContact(acc, '異所有者統合元', USER.koyanagi);
  const deal = await newDeal(acc, '異所有者統合商談', USER.director);
  assert.equal((await call(USER.director, 'POST', `/deals/${deal}/team`, { userId: USER.aoki, role: 'support', accessLevel: 'read' })).status, 201);
  assert.equal((await call(USER.director, 'POST', `/deals/${deal}/team`, { userId: USER.koyanagi, role: 'support', accessLevel: 'read' })).status, 201);
  const dirToken = (await call(USER.director, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken;
  const roleRes = await call(USER.director, 'POST', `/deals/${deal}/contacts`, { contactId: dup, role: 'champion', note: '機密メモ', contactRolesToken: dirToken });
  assert.equal(roleRes.status, 201);
  const attRes = await uploadAttachment(USER.director, 'contact', dup, 'secret.txt', 'secret');
  assert.equal(attRes.status, 201);

  // Before merge: aoki CANNOT see dup's role or attachment; koyanagi CAN.
  assert.equal((await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.items.length, 0);
  assert.equal((await call(USER.aoki, 'GET', `/attachments?objectType=contact&objectId=${dup}`)).status, 404);
  assert.equal((await call(USER.koyanagi, 'GET', `/deals/${deal}/contacts`)).body.items.length, 1);
  assert.equal((await call(USER.koyanagi, 'GET', `/attachments?objectType=contact&objectId=${dup}`)).body.items.length, 1);

  const merged = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: primary, duplicateIds: [dup] });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));

  // After merge: owner of surviving primary (aoki) CAN see role, note, and attachment; koyanagi CANNOT.
  const aokiRoles = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.items;
  assert.equal(aokiRoles.length, 1);
  assert.equal(aokiRoles[0].note, '機密メモ');
  assert.equal((await call(USER.aoki, 'GET', `/attachments?objectType=contact&objectId=${primary}`)).body.items.length, 1);
  assert.equal((await call(USER.koyanagi, 'GET', `/deals/${deal}/contacts`)).body.items.length, 0);
  assert.equal((await call(USER.koyanagi, 'GET', `/attachments?objectType=contact&objectId=${primary}`)).status, 404);
});
