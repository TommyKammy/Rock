import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_data';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown, target = app): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const r = await target.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text, headers: r.headers };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];

test('imports permissions: reps/unauthenticated are refused and denied attempts audited; malformed CSV rejected', async () => {
  assert.equal((await call(null, 'POST', '/imports/accounts', { csv: 'name\nX' })).status, 401);
  for (const path of ['/imports/accounts', '/imports/contacts', '/imports/deals']) {
    assert.equal((await call(USER.aoki, 'POST', path, { csv: 'name\nX' })).status, 403, path);
  }
  assert.equal((await call(USER.aoki, 'GET', '/duplicates')).status, 403);
  assert.equal((await call(USER.aoki, 'POST', '/duplicates/merge', { entity: 'account', primaryId: USER.aoki, duplicateIds: [USER.east] })).status, 403);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action='account.import' and outcome='denied'"))?.n, 1);
  assert.equal((await call(USER.east, 'POST', '/imports/accounts', { csv: 'unknown\nX' })).status, 422);
  assert.equal((await call(USER.east, 'POST', '/imports/accounts', { csv: 'name,name\nX,Y' })).status, 422);
  assert.equal((await call(USER.east, 'POST', '/imports/accounts', { dryRun: true })).status, 422);
  assert.equal((await call(USER.east, 'POST', '/imports/accounts', { csv: 'name\n"broken' })).status, 422);
  const missingAccount = await call(USER.east, 'POST', '/imports/deals', { csv: '商談名,取引先名,金額,完了予定日\nA,B,1,2026-01-01', dryRun: true });
  assert.equal(missingAccount.status, 200); assert.equal(missingAccount.body.imported, 0); assert.equal(missingAccount.body.errors.length, 1);
});

test('accounts CSV import: Japanese headers, BOM, dryRun, owner assignment, duplicate and invalid rows', async () => {
  const existing = await one('select name from rock.account where tenant_id=$1 and archived_at is null order by name limit 1', [TENANT]);
  const csv = '\uFEFF取引先名,業種,Webサイト,電話番号,担当者メール\r\nCSV取引先A,製造業,https://a.example.test,03-1111-1111,aoki@rock.example\r\n' + existing.name + ',製造業,,,aoki@rock.example\r\nCSV取引先A,重複,https://dup.example.test,,aoki@rock.example\r\n,名称なし,,,aoki@rock.example\r\nCSV取引先B,小売,https://b.example.test,,unknown@rock.example\r\n';
  const dry = await call(USER.east, 'POST', '/imports/accounts', { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.dryRun, true); assert.equal(dry.body.total, 5); assert.equal(dry.body.imported, 1); assert.equal(dry.body.skipped, 4); assert.equal(dry.body.errors.length, 2);
  assert.equal((await rows("select 1 from rock.account where name='CSV取引先A'")).length, 0);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action='account.import' and outcome='success'"))?.n, 0);
  const run = await call(USER.east, 'POST', '/imports/accounts', { csv });
  assert.equal(run.status, 200, JSON.stringify(run.body)); assert.equal(run.body.imported, 1); assert.equal(run.body.dryRun, false);
  const created = (await rows("select id, owner_id, industry, website, archived_at from rock.account where tenant_id=$1 and name='CSV取引先A'", [TENANT]))[0];
  assert.equal(created.owner_id, USER.aoki); assert.equal(created.industry, '製造業'); assert.equal(created.archived_at, null);
  const audit = await one("select detail from rock.audit_event where action='account.import' and outcome='success' order by id desc limit 1");
  assert.deepEqual(audit.detail, { total: 5, imported: 1, skipped: 4, errors: 2 });
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where event_type='accounts.imported'"))?.n, 1);
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where event_type='account.created' and payload->>'source'='import'"))?.n, 1);
});

test('contacts CSV import: account lookup, validation, primary flag, duplicate skip', async () => {
  const account = (await rows("select a.id, a.name from rock.account a where a.tenant_id=$1 and a.archived_at is null and a.name not like 'CSV取引先%' order by a.name limit 1", [TENANT]))[0];
  const existing = (await rows("select c.id, c.email, c.name from rock.contact c where c.tenant_id=$1 and c.account_id=$2 and c.email is not null and c.archived_at is null and c.owner_id in (select user_id from rock.visible_users($1,$3)) limit 1", [TENANT, account.id, USER.east]))[0];
  assert.ok(existing, 'seed contact with email exists');
  const lines = ['取引先名,氏名,役職,部署,メールアドレス,電話番号,携帯電話,主担当,担当者メール'];
  lines.push(account.name + ',CSV担当者A,課長,営業部,csv-contact@example.test,03-2222-2222,090-2222-2222,はい,aoki@rock.example');
  lines.push(account.name + ',' + existing.name + ',重複,営業部,' + existing.email + ',,,,aoki@rock.example');
  lines.push('存在しない取引先,CSV担当者B,,,,,,,aoki@rock.example');
  lines.push(account.name + ',CSV担当者C,,,bad-email,,,,aoki@rock.example');
  lines.push(account.name + ',CSV担当者D,,,csv-contact@example.test,,,,aoki@rock.example');
  const csv = lines.join('\r\n') + '\r\n';
  const dry = await call(USER.east, 'POST', '/imports/contacts', { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body)); assert.equal(dry.body.total, 5); assert.equal(dry.body.imported, 1); assert.equal(dry.body.errors.length, 2);
  const run = await call(USER.east, 'POST', '/imports/contacts', { csv });
  assert.equal(run.status, 200, JSON.stringify(run.body)); assert.equal(run.body.imported, 1);
  const c = (await rows("select account_id, owner_id, name, title, department, email, phone, mobile, is_primary from rock.contact where tenant_id=$1 and email='csv-contact@example.test'", [TENANT]))[0];
  assert.deepEqual([c.account_id, c.owner_id, c.name, c.title, c.department, c.phone, c.mobile, c.is_primary], [account.id, USER.aoki, 'CSV担当者A', '課長', '営業部', '03-2222-2222', '090-2222-2222', true]);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='contact.import' and outcome='success'"))?.n >= 1);
  // Re-importing same file skips the new contact as duplicate and accepts nothing.
  const again = await call(USER.east, 'POST', '/imports/contacts', { csv, dryRun: true });
  assert.equal(again.status, 200); assert.equal(again.body.imported, 0);
});

test('deals CSV import: Japanese headers, account/owner lookup, amount/date/stage/lost-reason rules, dryRun and audit', async () => {
  const account = (await rows("select id, name from rock.account where tenant_id=$1 and archived_at is null and name not like 'CSV取引先%' order by name limit 1", [TENANT]))[0];
  const existingDeal = await one("select name from rock.deal where tenant_id=$1 and account_id=$2 and archived_at is null limit 1", [TENANT, account.id]);
  const lines = ['商談名,取引先名,ステージ,金額,完了予定日,次の一手,次の一手の期限,失注理由,担当者メール'];
  lines.push('CSV商談A,' + account.name + ',提案,"1,200,000",2027-01-15,見積を送る,2027-01-10,,aoki@rock.example');
  lines.push('CSV商談B,' + account.name + ',ヒアリング,500000,2027-02-01,,,,aoki@rock.example');
  lines.push('CSV失注,C,,失注,100,2027-01-01,,,,aoki@rock.example');
  lines.push('CSV失注2,' + account.name + ',lost,100,2027-01-01,,,価格が合わない,aoki@rock.example');
  lines.push('CSV不正日付,' + account.name + ',contact,100,2027-02-30,,,,aoki@rock.example');
  lines.push('CSV金額不正,' + account.name + ',contact,abc,2027-01-01,,,,aoki@rock.example');
  lines.push('CSV取引先なし,存在しない取引先,contact,100,2027-01-01,,,,aoki@rock.example');
  if (existingDeal) lines.push(existingDeal.name + ',' + account.name + ',contact,100,2027-01-01,,,,aoki@rock.example');
  const csv = lines.join('\r\n') + '\r\n';
  const dry = await call(USER.east, 'POST', '/imports/deals', { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.total, lines.length - 1); assert.equal(dry.body.imported, 3); assert.equal(dry.body.errors.length, 4);
  assert.equal((await one("select count(*)::int as n from rock.deal where name='CSV商談A'"))?.n, 0);
  const run = await call(USER.east, 'POST', '/imports/deals', { csv });
  assert.equal(run.status, 200, JSON.stringify(run.body)); assert.equal(run.body.imported, dry.body.imported);
  const a = await one("select account_id, owner_id, stage, amount, close_date::text as close_date, next_step, next_step_due_date::text as due from rock.deal where tenant_id=$1 and name='CSV商談A'", [TENANT]);
  assert.deepEqual([a.account_id, a.owner_id, a.stage, Number(a.amount), a.close_date, a.next_step, a.due], [account.id, USER.aoki, 'proposal', 1200000, '2027-01-15', '見積を送る', '2027-01-10']);
  const lost = await one("select lost_reason, stage from rock.deal where tenant_id=$1 and name='CSV失注2'", [TENANT]);
  assert.deepEqual([lost.stage, lost.lost_reason], ['lost', '価格が合わない']);
  assert.ok((await one("select count(*)::int as n from rock.outbox_event where event_type='deal.created' and payload->>'source'='import'"))?.n >= 2);
});

async function idOf(sql: string, params: unknown[] = []) { const r = (await db.write((q) => q(sql, params))).rows[0]; return r.id as string; }

test('duplicate detection and transactional account merge moves contacts, deals, leads, tasks and documents; rep refused', async () => {
  const dupName = '重複検証株式会社';
  const primary = await idOf("insert into rock.account (tenant_id, owner_id, name, website, phone, custom) values ($1,$2,$3,'https://www.dup.example.test/a','03-1','{\"keep\":\"p\"}'::jsonb) returning id", [TENANT, USER.aoki, dupName]);
  const dup1 = await idOf("insert into rock.account (tenant_id, owner_id, name, website, phone, custom) values ($1,$2,$3,'https://dup.example.test/b','03-2','{\"keep\":\"d\",\"only\":\"one\"}'::jsonb) returning id", [TENANT, USER.aoki, '重複検証株式会社 ']);
  const dup2 = await idOf("insert into rock.account (tenant_id, owner_id, name, website) values ($1,$2,'別名の重複先','http://www.dup.example.test/c') returning id", [TENANT, USER.fujino]);
  const contact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email) values ($1,$2,$3,'重複担当者','dup-contact@example.test') returning id", [TENANT, dup1, USER.aoki]);
  const contact2 = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email) values ($1,$2,$3,'重複担当者2','DUP-CONTACT@example.test') returning id", [TENANT, dup2, USER.fujino]);
  const deal = await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id) values ($1,$2,$3,'重複検証商談','discovery',1000000,'2027-01-20',$4) returning id", [TENANT, dup1, USER.aoki, contact2]);
  const lead = await idOf("insert into rock.lead (tenant_id, company_name, contact_name, email, owner_id, converted_account_id, converted_contact_id) values ($1,'重複検証株式会社','重複担当者','dup-lead@example.test',$2,$3,$4) returning id", [TENANT, USER.aoki, dup2, contact2]);
  const lead2 = await idOf("insert into rock.lead (tenant_id, company_name, contact_name, email, owner_id) values ($1,'重複検証会社','別担当','DUP-LEAD@example.test',$2) returning id", [TENANT, USER.aoki]);
  const task1 = await idOf("insert into rock.task (tenant_id, title, assignee_id, created_by, account_id) values ($1,'重複タスクA',$2,$2,$3) returning id", [TENANT, USER.aoki, dup1]);
  const task2 = await idOf("insert into rock.task (tenant_id, title, assignee_id, created_by, contact_id, lead_id) values ($1,'重複タスクB',$2,$2,$3,$4) returning id", [TENANT, USER.aoki, contact2, lead]);
  const doc = await idOf("insert into rock.note_document (tenant_id, account_id, title, doc, created_by, updated_by) values ($1,$2,'重複資料','{}'::jsonb,$3,$3) returning id", [TENANT, dup1, USER.aoki]);

  const dup = await get(USER.east, '/duplicates');
  const accName = dup.groups.find((g: any) => g.entity === 'account' && g.match === 'name' && g.key === '重複検証株式会社');
  assert.ok(accName, 'name duplicate group detected'); assert.ok(accName.records.some((r: any) => r.id === primary) && accName.records.some((r: any) => r.id === dup1));
  const accDomain = dup.groups.find((g: any) => g.entity === 'account' && g.match === 'domain' && g.key === 'dup.example.test');
  assert.ok(accDomain && accDomain.records.length >= 3, 'domain duplicate group detected');
  const cEmail = dup.groups.find((g: any) => g.entity === 'contact' && g.match === 'email' && g.key === 'dup-contact@example.test');
  assert.ok(cEmail && cEmail.records.length >= 2, 'contact email duplicates detected');
  const lEmail = dup.groups.find((g: any) => g.entity === 'lead' && g.match === 'email' && g.key === 'dup-lead@example.test');
  assert.ok(lEmail && lEmail.records.length >= 2, 'lead email duplicates detected');
  assert.equal((await call(USER.fujino, 'GET', '/duplicates')).status, 403);

  // Validation of merge targets.
  for (const body of [
    { entity: 'account', primaryId: primary, duplicateIds: [] }, { entity: 'account', primaryId: primary, duplicateIds: [primary] },
    { entity: 'account', primaryId: primary, duplicateIds: [dup1, dup1] }, { entity: 'unknown', primaryId: primary, duplicateIds: [dup1] },
    { entity: 'account', primaryId: primary, duplicateIds: ['not-uuid'] },
  ]) assert.equal((await call(USER.east, 'POST', '/duplicates/merge', body)).status, 422, JSON.stringify(body));
  assert.equal((await call(USER.east, 'POST', '/duplicates/merge', { entity: 'account', primaryId: primary, duplicateIds: [USER.aoki] })).status, 404);

  const merged = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'account', primaryId: primary, duplicateIds: [dup1, dup2] });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.entity, 'account'); assert.equal(merged.body.primaryId, primary);
  assert.deepEqual(merged.body.mergedIds, [dup1, dup2]);
  assert.equal(merged.body.counts.contacts, 2); assert.equal(merged.body.counts.deals, 1); assert.equal(merged.body.counts.leads, 1); assert.equal(merged.body.counts.tasks, 1); assert.equal(merged.body.counts.documents, 1);
  assert.equal((await one("select account_id from rock.contact where id=$1", [contact]))?.account_id, primary);
  assert.equal((await one("select account_id from rock.contact where id=$1", [contact2]))?.account_id, primary);
  assert.equal((await one("select account_id from rock.deal where id=$1", [deal]))?.account_id, primary);
  assert.equal((await one("select converted_account_id from rock.lead where id=$1", [lead]))?.converted_account_id, primary);
  assert.equal((await one("select account_id from rock.task where id=$1", [task1]))?.account_id, primary);
  assert.equal((await one("select account_id from rock.note_document where id=$1", [doc]))?.account_id, primary);
  const archived = await rows("select id, archived_at from rock.account where id = any($1::uuid[]) order by id", [[dup1, dup2]]);
  assert.ok(archived.every((r: any) => r.archived_at !== null));
  const pc = await one("select custom from rock.account where id=$1", [primary]);
  assert.deepEqual(pc.custom, { keep: 'p', only: 'one' });
  const audit = await one("select detail from rock.audit_event where action='account.merge' order by id desc limit 1");
  assert.equal(audit.detail.primaryId, primary); assert.deepEqual(audit.detail.mergedIds, [dup1, dup2]);
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where event_type='account.merged'"))?.n, 1);
  // Merging an archived duplicate again is refused.
  assert.equal((await call(USER.east, 'POST', '/duplicates/merge', { entity: 'account', primaryId: primary, duplicateIds: [dup1] })).status, 404);

  // Contact merge: links on deals/tasks/leads move, duplicate archived, primary fills blanks.
  const cResult = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: contact, duplicateIds: [contact2] });
  assert.equal(cResult.status, 200, JSON.stringify(cResult.body));
  assert.equal(cResult.body.counts.deals, 1); assert.equal(cResult.body.counts.tasks, 1); assert.equal(cResult.body.counts.leads, 1);
  assert.equal((await one("select primary_contact_id from rock.deal where id=$1", [deal]))?.primary_contact_id, contact);
  assert.equal((await one("select contact_id from rock.task where id=$1", [task2]))?.contact_id, contact);
  assert.equal((await one("select converted_contact_id from rock.lead where id=$1", [lead]))?.converted_contact_id, contact);
  assert.notEqual((await one("select archived_at from rock.contact where id=$1", [contact2]))?.archived_at, null);
  // Lead merge: tasks move, duplicate archived.
  const lResult = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'lead', primaryId: lead, duplicateIds: [lead2] });
  assert.equal(lResult.status, 200, JSON.stringify(lResult.body)); assert.equal(lResult.body.counts.tasks, 0);
  assert.notEqual((await one("select archived_at from rock.lead where id=$1", [lead2]))?.archived_at, null);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action in ('account.merge','contact.merge','lead.merge') and outcome='success'"))?.n, 3);
  // Merged duplicates stay archived for history but cannot be restored as live records.
  for (const [entity, table, id] of [['accounts', 'account', dup1], ['contacts', 'contact', contact2], ['leads', 'lead', lead2]] as const) {
    const archivedRow = await one('select version from rock.' + table + ' where id=$1', [id]);
    const refused = await call(USER.east, 'POST', '/' + entity + '/' + id + '/restore', { version: archivedRow.version });
    assert.equal(refused.status, 409, entity + ' merged duplicate restore should be refused'); assert.match(refused.body.error, /統合済み/);
  }
  // A manager cannot merge a contact outside their visible team (west rep's contact).
  const westContact = await one("select id from rock.contact where tenant_id=$1 and owner_id=$2 and archived_at is null limit 1", [TENANT, USER.koyanagi]);
  if (westContact) assert.equal((await call(USER.east, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: contact, duplicateIds: [westContact.id] })).status, 404);
});

test('enhanced CSV export adds BOM, Japanese headers and active custom fields while legacy export stays compatible', async () => {
  const def = await call(USER.director, 'POST', '/custom-fields', { objectType: 'deal', key: 'budget_confirm', label: '予算確認', type: 'boolean' });
  assert.equal(def.status, 201, JSON.stringify(def.body));
  // Set a custom value on an aoki deal using PATCH (host custom flow).
  const deals = await get(USER.aoki, '/deals');
  const target = deals.find((d: any) => d.is_open);
  const patched = await call(USER.aoki, 'PATCH', '/deals/' + target.id, { version: target.version, custom: { budget_confirm: true } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));

  const legacy = await call(USER.east, 'GET', '/exports/deals');
  assert.equal(legacy.status, 200); assert.notEqual(legacy.text.charCodeAt(0), 0xFEFF);
  assert.ok(legacy.text.split('\r\n')[0].startsWith('id,name,account_name'));
  const enhRes = await app.request('/api/exports/deals/enhanced', { headers: { 'x-rock-user': USER.east } });
  assert.equal(enhRes.status, 200); assert.ok(enhRes.headers.get('content-type')?.includes('text/csv'));
  const rawBytes = Buffer.from(await enhRes.arrayBuffer());
  assert.deepEqual([...rawBytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'enhanced export starts with UTF-8 BOM');
  const enhText = rawBytes.subarray(3).toString('utf8');
  const lines = enhText.split('\r\n'); const head = lines[0].split(',');
  assert.ok(head.includes('商談名') && head.includes('金額（円）') && head.includes('予算確認'), head.join('|'));
  const idx = head.indexOf('予算確認'); assert.ok(idx > 0);
  const parseLine = (line: string): string[] => { const cells: string[] = []; let v = ''; let q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (q) { if (ch === '"' && line[i + 1] === '"') { v += '"'; i++; } else if (ch === '"') q = false; else v += ch; } else if (ch === '"' && v === '') q = true; else if (ch === ',') { cells.push(v); v = ''; } else v += ch; } cells.push(v); return cells; };
  const row = lines.slice(1).filter(Boolean).map(parseLine).find((cells) => cells[0] === target.id);
  assert.ok(row, 'target row found'); assert.equal(row![idx], 'true');
  // Reps are refused and denied attempts audited; other resources work, quotes have no custom columns.
  assert.equal((await call(USER.aoki, 'GET', '/exports/deals/enhanced')).status, 403);
  const accountsRes = await app.request('/api/exports/accounts/enhanced', { headers: { 'x-rock-user': USER.east } });
  assert.equal(accountsRes.status, 200); const accBuf = Buffer.from(await accountsRes.arrayBuffer()); assert.deepEqual([...accBuf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]); assert.ok(accBuf.subarray(3).toString('utf8').split('\r\n')[0].includes('取引先名'));
  const quotesRes = await app.request('/api/exports/quotes/enhanced', { headers: { 'x-rock-user': USER.east } });
  assert.equal(quotesRes.status, 200); const qBuf = Buffer.from(await quotesRes.arrayBuffer()); assert.ok(qBuf.subarray(3).toString('utf8').split('\r\n')[0].includes('見積番号'));
});

test('merge guards: managers can only merge accounts they can edit; contacts must belong to the same account', async () => {
  const primary = await one("select id from rock.account where tenant_id=$1 and owner_id=$2 and archived_at is null limit 1", [TENANT, USER.aoki]);
  assert.ok(primary, 'aoki-owned account exists');
  const westId = await idOf("insert into rock.account (tenant_id, owner_id, name, website) values ($1,$2,'西日本専用統合先','https://west-merge.example.test') returning id", [TENANT, USER.koyanagi]);
  const blocked = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'account', primaryId: primary.id, duplicateIds: [westId] });
  assert.equal(blocked.status, 404, 'manager cannot archive/merge an account outside their visible team');
  assert.equal((await one('select archived_at from rock.account where id=$1', [westId])).archived_at, null);
  const c1 = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email) values ($1,$2,$3,'同一取引先検証A','merge-a@example.test') returning id", [TENANT, primary.id, USER.aoki]);
  const c2 = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email) values ($1,$2,$3,'別取引先検証B','merge-b@example.test') returning id", [TENANT, westId, USER.aoki]);
  const cross = await call(USER.east, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: c1, duplicateIds: [c2] });
  assert.equal(cross.status, 422); assert.ok(cross.body.error.includes('同じ取引先'));
  assert.equal((await one('select archived_at from rock.contact where id=$1', [c2])).archived_at, null);
});

const newAccount = (name: string, parentId: string | null = null) => idOf('insert into rock.account (tenant_id, owner_id, name, parent_account_id) values ($1,$2,$3,$4) returning id', [TENANT, USER.aoki, name, parentId]);
const newContact = (accountId: string, name: string) => idOf('insert into rock.contact (tenant_id, account_id, owner_id, name) values ($1,$2,$3,$4) returning id', [TENANT, accountId, USER.aoki, name]);
const newDeal = (accountId: string, name: string) => idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1,$2,$3,$4,'discovery',1000000,'2027-01-20') returning id", [TENANT, accountId, USER.aoki, name]);
const newRole = (dealId: string, contactId: string, role: string, isPrimary: boolean, note = '') => idOf('insert into rock.deal_contact_role (tenant_id, deal_id, contact_id, role, is_primary, note) values ($1,$2,$3,$4,$5,$6) returning id', [TENANT, dealId, contactId, role, isPrimary, note]);
const newAttachment = (objectType: string, objectId: string) => idOf("insert into rock.attachment (tenant_id, object_type, object_id, uploader_id, file_name, content_type, size_bytes, storage_key, storage_backend) values ($1,$2,$3,$4,'merge.txt','text/plain',1,$5,'local') returning id", [TENANT, objectType, objectId, USER.aoki, `merge-test/${objectType}/${objectId}`]);
const merge = (entity: 'account' | 'contact', primaryId: string, duplicateIds: string[]) => call(USER.east, 'POST', '/duplicates/merge', { entity, primaryId, duplicateIds });
const parentOf = async (id: string) => (await one('select parent_account_id from rock.account where id=$1', [id])).parent_account_id;

test('account merge moves contracts, installed assets, child accounts and attachments to the primary', async () => {
  const primary = await newAccount('付替検証 統合先');
  const dup = await newAccount('付替検証 統合元');
  const child = await newAccount('付替検証 子会社', dup);
  const contract = await idOf("insert into rock.contract (tenant_id, contract_number, account_id, title, start_date, end_date, owner_id, created_by) values ($1,'MERGE-C-1',$2,'付替検証契約','2027-01-01','2027-12-31',$3,$3) returning id", [TENANT, dup, USER.aoki]);
  const asset = await idOf("insert into rock.installed_asset (tenant_id, asset_code, account_id, contract_id, name, owner_id, created_by) values ($1,'MERGE-A-1',$2,$3,'付替検証資産',$4,$4) returning id", [TENANT, dup, contract, USER.aoki]);
  const attachment = await newAttachment('account', dup);
  // Same UUID under a different object type must not be touched: references are typed.
  const unrelated = await newAttachment('deal', dup);

  const merged = await merge('account', primary, [dup]);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  for (const [table, id] of [['contract', contract], ['installed_asset', asset]] as const) {
    const row = await one(`select account_id, version, updated_at > created_at as touched from rock.${table} where id=$1`, [id]);
    assert.deepEqual(row, { account_id: primary, version: 2, touched: true }, table);
  }
  assert.deepEqual(await one('select parent_account_id, version from rock.account where id=$1', [child]), { parent_account_id: primary, version: 2 });
  const hierarchy = await get(USER.east, `/accounts/${primary}/hierarchy`);
  assert.deepEqual(hierarchy.children.map((r: any) => r.id), [child]);
  assert.deepEqual((await get(USER.east, `/attachments?objectType=account&objectId=${primary}`)).items.map((r: any) => r.id), [attachment]);
  assert.equal((await one('select object_id from rock.attachment where id=$1', [unrelated])).object_id, dup);

  const { counts } = merged.body;
  assert.deepEqual([counts.contracts, counts.assets, counts.children, counts.attachments], [1, 1, 1, 1]);
  const audit = await one("select detail from rock.audit_event where action='account.merge' and object_id=$1", [primary]);
  assert.deepEqual(audit.detail.counts, counts);
});

test('account merge keeps the hierarchy free of self references, archived parents, cycles and excess depth', async () => {
  // The primary sits below two of the duplicates: it inherits the nearest parent that survives the merge.
  const top = await newAccount('階層検証 最上位');
  const upper = await newAccount('階層検証 上位重複', top);
  const lower = await newAccount('階層検証 下位重複', upper);
  const primary = await newAccount('階層検証 統合先', lower);
  const sibling = await newAccount('階層検証 兄弟', lower);
  const nested = await merge('account', primary, [upper, lower]);
  assert.equal(nested.status, 200, JSON.stringify(nested.body));
  assert.equal(await parentOf(primary), top);
  assert.equal(await parentOf(sibling), primary);
  assert.equal(nested.body.counts.children, 1, 'only surviving children are counted');

  // Merging a root into its own direct child leaves the child as the new root.
  const root = await newAccount('階層検証 根');
  const direct = await newAccount('階層検証 直下', root);
  assert.equal((await merge('account', direct, [root])).status, 200);
  assert.equal(await parentOf(direct), null);

  // primary -> middle -> dup: middle would be both parent and child of the primary, so nothing is changed.
  const dup = await newAccount('循環検証 統合元');
  const middle = await newAccount('循環検証 中間', dup);
  const leaf = await newAccount('循環検証 統合先', middle);
  const contact = await newContact(dup, '循環検証担当');
  const cycle = await merge('account', leaf, [dup]);
  assert.equal(cycle.status, 422, JSON.stringify(cycle.body));
  assert.equal(cycle.body.code, 'ACCOUNT_HIERARCHY_CYCLE');
  assert.equal(await parentOf(middle), dup);
  assert.equal((await one('select archived_at from rock.account where id=$1', [dup])).archived_at, null);
  assert.equal((await one('select account_id from rock.contact where id=$1', [contact])).account_id, dup);

  // A primary at the maximum depth cannot take over children.
  let deepest: string | null = null;
  for (let i = 1; i <= 20; i++) deepest = await newAccount(`深さ検証 ${i}`, deepest);
  const wide = await newAccount('深さ検証 統合元');
  const wideChild = await newAccount('深さ検証 子', wide);
  const deep = await merge('account', deepest!, [wide]);
  assert.equal(deep.status, 422, JSON.stringify(deep.body));
  assert.equal(deep.body.code, 'ACCOUNT_HIERARCHY_TOO_DEEP');
  assert.equal(await parentOf(wideChild), wide);

  // An already archived parent of the primary does not block a merge that cannot create a cycle.
  const archivedParent = await newAccount('保管親検証 親');
  const under = await newAccount('保管親検証 統合先', archivedParent);
  const other = await newAccount('保管親検証 統合元');
  const otherChild = await newAccount('保管親検証 子', other);
  await db.write((q) => q('update rock.account set archived_at = now() where id = $1', [archivedParent]));
  assert.equal((await merge('account', under, [other])).status, 200);
  assert.equal(await parentOf(otherChild), under);
});

test('contact merge moves deal contact roles and attachments, folding roles that collide on the same deal', async () => {
  const account = await newAccount('関係者付替検証');
  const [primary, dupA, dupB, bystander] = await Promise.all(['統合先', '統合元A', '統合元B', '無関係'].map((n) => newContact(account, '関係者 ' + n)));
  const [moved, collided, dupsOnly] = await Promise.all(['移動', '衝突', '重複同士'].map((n) => newDeal(account, '関係者検証 ' + n)));
  await newRole(moved, dupA, 'champion', true, '移動メモ');
  await newRole(moved, bystander, 'other', false, '無関係メモ');
  await newRole(collided, primary, 'influencer', false);
  await newRole(collided, dupA, 'decision_maker', true, '補完メモ');
  await newRole(dupsOnly, dupA, 'evaluator', false, 'Aのメモ');
  await newRole(dupsOnly, dupB, 'procurement', true, '');
  const attachment = await newAttachment('contact', dupA);

  const merged = await merge('contact', primary, [dupA, dupB]);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const rolesOf = async (dealId: string) => (await get(USER.east, `/deals/${dealId}/contacts`)).items.map((r: any) => [r.contactId, r.role, r.isPrimary, r.note]);
  assert.deepEqual(await rolesOf(moved), [[primary, 'champion', true, '移動メモ'], [bystander, 'other', false, '無関係メモ']]);
  // The primary's own role wins; the primary flag and a blank note are taken over from the duplicate.
  assert.deepEqual(await rolesOf(collided), [[primary, 'influencer', true, '補完メモ']]);
  // Without a role for the primary, the duplicate flagged as primary on the deal wins.
  assert.deepEqual(await rolesOf(dupsOnly), [[primary, 'procurement', true, 'Aのメモ']]);
  assert.equal((await one('select count(*)::int as n from rock.deal_contact_role where contact_id = any($1::uuid[])', [[dupA, dupB]])).n, 0);
  assert.deepEqual((await get(USER.east, `/attachments?objectType=contact&objectId=${primary}`)).items.map((r: any) => r.id), [attachment]);

  const { counts } = merged.body;
  assert.deepEqual([counts.contactRoles, counts.contactRolesFolded, counts.attachments], [2, 2, 1]);
  const audit = await one("select detail from rock.audit_event where action='contact.merge' and object_id=$1", [primary]);
  assert.deepEqual(audit.detail.counts, counts);
});

// Mirrors the column changes of the contacts step in POST /retention/run. Deal role notes are intentionally left as is.
const anonymize = (id: string) => db.write((q) => q("update rock.contact set name='匿名化済み担当者', title='', department='', email='', phone='', mobile='', custom='{}'::jsonb, is_primary=false, anonymized_at=now(), version=version+1 where id=$1", [id]));
/** Everything a contact merge could change for the given contacts, plus the number of successful merges audited. */
const contactState = async (ids: string[]) => ({
  contacts: await rows('select * from rock.contact where id = any($1::uuid[]) order by id', [ids]),
  roles: await rows('select * from rock.deal_contact_role where contact_id = any($1::uuid[]) order by id', [ids]),
  deals: await rows('select id, primary_contact_id, version from rock.deal where primary_contact_id = any($1::uuid[]) order by id', [ids]),
  audits: await rows("select id from rock.audit_event where action='contact.merge' and outcome='success' and object_id = any($1::text[])", [ids]),
});
async function assertAnonymizedRefused(primaryId: string, duplicateIds: string[]) {
  const ids = [primaryId, ...duplicateIds];
  const before = await contactState(ids);
  assert.equal(before.audits.length, 0);
  const refused = await merge('contact', primaryId, duplicateIds);
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'CONTACT_ANONYMIZED');
  assert.deepEqual(await contactState(ids), before);
}
async function contactWithRole(accountId: string, name: string, note: string) {
  const id = await newContact(accountId, name);
  await db.write((q) => q("update rock.contact set title='部長', department='営業部', email='anonymize-merge@example.test', phone='03-0000-0000', mobile='090-0000-0000', custom='{\"memo\":\"個人情報\"}'::jsonb where id=$1", [id]));
  const deal = await newDeal(accountId, name + ' 商談');
  await newRole(deal, id, 'champion', true, note);
  await db.write((q) => q('update rock.deal set primary_contact_id=$2 where id=$1', [deal, id]));
  return id;
}

test('contact merge refuses an anonymized duplicate and leaves roles, notes and both contacts untouched', async () => {
  const account = await newAccount('匿名化統合検証 重複側');
  const primary = await newContact(account, '統合先');
  const dup = await contactWithRole(account, '統合元', '匿名化後も残るメモ');
  await anonymize(dup);
  await assertAnonymizedRefused(primary, [dup]);
});

test('contact merge refuses an anonymized primary so personal data is not written back', async () => {
  const account = await newAccount('匿名化統合検証 統合先');
  const primary = await newContact(account, '統合先');
  const dup = await contactWithRole(account, '統合元', 'メモ');
  await anonymize(primary);
  await assertAnonymizedRefused(primary, [dup]);
  assert.deepEqual(await one('select title, department, email, phone, mobile, custom from rock.contact where id=$1', [primary]), { title: '', department: '', email: '', phone: '', mobile: '', custom: {} });
});

test('contact merge refuses the whole request when only one of several duplicates is anonymized', async () => {
  const account = await newAccount('匿名化統合検証 複数');
  const primary = await newContact(account, '統合先');
  const live = await contactWithRole(account, '統合元A', 'メモA');
  const anonymized = await contactWithRole(account, '統合元B', 'メモB');
  await anonymize(anonymized);
  await assertAnonymizedRefused(primary, [live, anonymized]);
});

test('contact merge reports an invisible anonymized contact as not found, without revealing its state', async () => {
  const account = await newAccount('匿名化統合検証 閲覧不可');
  const primary = await newContact(account, '統合先');
  const visible = await newContact(account, '閲覧可の匿名化済み');
  const hidden = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name) values ($1,$2,$3,'閲覧不可') returning id", [TENANT, account, USER.koyanagi]);
  await anonymize(hidden); await anonymize(visible);
  for (const duplicateIds of [[hidden], [visible, hidden]]) {
    const r = await merge('contact', primary, duplicateIds);
    assert.equal(r.status, 404, JSON.stringify(r.body));
    assert.notEqual(r.body.code, 'CONTACT_ANONYMIZED');
  }
});

test('account merge still moves anonymized contacts and keeps them anonymized', async () => {
  const primary = await newAccount('匿名化統合検証 取引先統合先');
  const dup = await newAccount('匿名化統合検証 取引先統合元');
  const contact = await newContact(dup, '匿名化対象');
  await anonymize(contact);
  const { anonymized_at: anonymizedAt } = await one('select anonymized_at from rock.contact where id=$1', [contact]);
  assert.ok(anonymizedAt);
  const merged = await merge('account', primary, [dup]);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.counts.contacts, 1);
  assert.deepEqual(await one('select account_id, anonymized_at, name from rock.contact where id=$1', [contact]), { account_id: primary, anonymized_at: anonymizedAt, name: '匿名化済み担当者' });
});

test('concurrent account and contact merges over the same contact and deal do not deadlock', async () => {
  const primary = await newAccount('同時統合検証 統合先');
  const dup = await newAccount('同時統合検証 統合元');
  const elsewhere = await newAccount('同時統合検証 別取引先');
  const contact = await newContact(dup, '同時統合検証 担当');
  // Sorts before every other contact, so the contact merge locks it first and can be paused there.
  const gate = await idOf("insert into rock.contact (id, tenant_id, account_id, owner_id, name) values ('00000000-0000-4000-8000-000000000001',$1,$2,$3,'同時統合検証 待機用') returning id", [TENANT, elsewhere, USER.aoki]);
  const deal = await newDeal(dup, '同時統合検証 商談');
  await newRole(deal, contact, 'champion', true);
  const waitForBlocked = async (n: number) => {
    for (let i = 0; i < 200; i++) {
      if ((await one("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).n >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`expected ${n} blocked sessions`);
  };
  let contactMerge!: ReturnType<typeof merge>; let accountMerge!: ReturnType<typeof merge>;
  await db.write(async (q) => {
    await q('select id from rock.contact where id = $1 for update', [gate]);
    contactMerge = merge('contact', contact, [gate]);
    await waitForBlocked(1);
    accountMerge = merge('account', primary, [dup]);
    await waitForBlocked(2);
  });
  const [contactResult, accountResult] = await Promise.all([contactMerge, accountMerge]);
  // The contacts belong to different accounts, so the contact merge is refused by validation, not aborted by the database.
  assert.equal(contactResult.status, 422, JSON.stringify(contactResult.body));
  assert.equal(accountResult.status, 200, JSON.stringify(accountResult.body));
  assert.equal((await one('select account_id from rock.deal where id=$1', [deal])).account_id, primary);
});

const until = async (what: string, condition: () => boolean | Promise<boolean>) => {
  for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
};
const blockedBy = async (pid: number): Promise<number[]> => (await rows('select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))', [pid])).map((r) => r.pid);
const pidOf = async (q: Parameters<Parameters<typeof db.write>[0]>[0]): Promise<number> => (await q('select pg_backend_pid() as pid')).rows[0].pid;

/**
 * Runs `during` in the gap where a contact merge has locked its deals but none of its contacts yet:
 * `gate` sorts before the other merged contacts, so holding it stops the merge at its first contact lock.
 */
async function mergeInterruptedBy(primary: string, gate: string, dup: string, during: () => Promise<void>) {
  let merged!: ReturnType<typeof merge>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.contact where id = $1 for update', [gate]);
    merged = merge('contact', primary, [gate, dup]);
    await until('the merge waits for the gate contact', async () => (await blockedBy(pid)).length === 1);
    await during();
  });
  return { merged }; // wrapped, so that awaiting this function does not wait for the merge
}
const newGate = (accountId: string, n: number) => idOf("insert into rock.contact (id, tenant_id, account_id, owner_id, name) values ($1,$2,$3,$4,'待機用') returning id", [`00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`, TENANT, accountId, USER.aoki]);
const addRole = async (dealId: string, contactId: string, isPrimary: boolean) => {
  const r = await call(USER.east, 'POST', `/deals/${dealId}/contacts`, { contactId, role: 'champion', isPrimary });
  assert.equal(r.status, 201, JSON.stringify(r.body));
};
const primariesOf = async (dealId: string) => (await rows('select contact_id from rock.deal_contact_role where deal_id = $1 and is_primary', [dealId])).map((r) => r.contact_id);

test('contact merge is refused without side effects when a deal is linked to its contacts after the deals were locked', async () => {
  const links: [string, (deal: string, primary: string, dup: string) => Promise<void>][] = [
    ['deal contact roles', async (deal, primary, dup) => { await addRole(deal, primary, false); await addRole(deal, dup, true); }],
    ['primary contact of the deal', async (deal, _primary, dup) => {
      const { version } = await one('select version from rock.deal where id = $1', [deal]);
      const r = await call(USER.east, 'PATCH', `/deals/${deal}`, { version, primaryContactId: dup });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }],
  ];
  for (const [i, [name, link]] of links.entries()) {
    const account = await newAccount('統合競合検証 ' + name);
    const [primary, dup] = [await newContact(account, '統合競合 統合先'), await newContact(account, '統合競合 統合元')];
    const gate = await newGate(account, i);
    // A deal that is linked, and therefore locked, from the start must not hide the one linked later.
    const known = await newDeal(account, '統合競合 既知の商談');
    await newRole(known, dup, 'evaluator', true);
    const deal = await newDeal(account, '統合競合 後から紐づく商談');
    const state = async () => ({
      contacts: await rows('select id, name, version, archived_at, updated_at from rock.contact where account_id = $1 order by id', [account]),
      deals: await rows('select id, primary_contact_id, version, updated_at from rock.deal where account_id = $1 order by id', [account]),
      roles: await rows('select id, deal_id, contact_id, role, is_primary, note, updated_at from rock.deal_contact_role where deal_id = any($1::uuid[]) order by id', [[known, deal]]),
      audits: (await one("select count(*)::int as n from rock.audit_event where action = 'contact.merge' and object_id = $1", [primary])).n,
      events: (await one("select count(*)::int as n from rock.outbox_event where event_type = 'contact.merged' and aggregate_id = $1", [primary])).n,
    });

    let before!: Awaited<ReturnType<typeof state>>;
    const { merged } = await mergeInterruptedBy(primary, gate, dup, async () => { await link(deal, primary, dup); before = await state(); });
    const refused = await merged;
    assert.equal(refused.status, 409, `${name}: ${JSON.stringify(refused.body)}`);
    assert.deepEqual([refused.body.code, refused.body.error], ['CONTACT_MERGE_CONFLICT', 'ほかの操作と重なったため統合できませんでした。もう一度お試しください。'], name);
    assert.deepEqual(await state(), before, name);
    assert.deepEqual([before.audits, before.events], [0, 0], name);
    if (i === 0) assert.deepEqual(await primariesOf(deal), [dup]);

    const retried = await merge('contact', primary, [gate, dup]);
    assert.equal(retried.status, 200, `${name}: ${JSON.stringify(retried.body)}`);
    if (i === 0) assert.deepEqual(await primariesOf(deal), [primary]);
    else assert.equal((await one('select primary_contact_id from rock.deal where id = $1', [deal])).primary_contact_id, primary);
    assert.deepEqual(await primariesOf(known), [primary], name);
  }
});

test('a deal keeps a single primary contact when a contact merge overlaps with role edits', async () => {
  const account = await newAccount('主担当競合検証');
  const [primary, dup, other] = [await newContact(account, '主担当競合 統合先'), await newContact(account, '主担当競合 統合元'), await newContact(account, '主担当競合 別の担当')];
  const gate = await newGate(account, 50);
  const deal = await newDeal(account, '主担当競合 商談');
  // The merge moves tasks after the roles, so holding this task stops a merge that got that far before it commits.
  const task = await idOf("insert into rock.task (tenant_id, title, assignee_id, created_by, contact_id) values ($1,'主担当競合 タスク',$2,$2,$3) returning id", [TENANT, USER.aoki, dup]);
  let merged!: ReturnType<typeof merge>; let promoted!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.task where id = $1 for update', [task]);
    ({ merged } = await mergeInterruptedBy(primary, gate, dup, async () => { await addRole(deal, primary, false); await addRole(deal, dup, true); }));
    let mergeDone = false; void merged.then(() => { mergeDone = true; });
    let mergePid: number | undefined;
    await until('the merge finishes or waits for the task', async () => { [mergePid] = await blockedBy(pid); return mergeDone || mergePid !== undefined; });
    promoted = call(USER.east, 'POST', `/deals/${deal}/contacts`, { contactId: other, role: 'decision_maker', isPrimary: true });
    let promoteDone = false; void promoted.then(() => { promoteDone = true; });
    await until('the role edit finishes or waits for the merge', async () => promoteDone || (mergePid !== undefined && (await blockedBy(mergePid)).length > 0));
  });
  const [mergeResult, promoteResult] = await Promise.all([merged, promoted]);
  assert.equal(promoteResult.status, 201, JSON.stringify(promoteResult.body));
  assert.deepEqual(await primariesOf(deal), [other]);
  assert.equal(mergeResult.status, 409, JSON.stringify(mergeResult.body));
  assert.equal((await merge('contact', primary, [gate, dup])).status, 200);
  assert.deepEqual(await primariesOf(deal), [other]);
});

const newContract = (accountId: string, title: string) => idOf("insert into rock.contract (tenant_id, contract_number, account_id, title, status, start_date, end_date, owner_id, created_by) values ($1, 'CT-T-' || gen_random_uuid(), $2, $3, 'active', '2026-01-01', '2026-12-31', $4, $4) returning id", [TENANT, accountId, title, USER.aoki]);
const contractsOf = async (accountId: string) => (await rows('select id from rock.contract where account_id = $1', [accountId])).map((r) => r.id).sort();
const renew = async (contractId: string) => call(USER.east, 'POST', `/contracts/${contractId}/renew`, { version: (await one('select version from rock.contract where id = $1', [contractId])).version });

test('account merge is refused without side effects when a contract of the duplicate is renewed first', async () => {
  const [primary, dup] = [await newAccount('契約更新競合 統合先'), await newAccount('契約更新競合 統合元')];
  const contact = await newContact(dup, '契約更新競合 担当');
  const contract = await newContract(dup, '契約更新競合 契約');
  const state = async () => ({
    accounts: await rows('select id, version, archived_at, updated_at from rock.account where id = any($1::uuid[]) order by id', [[primary, dup]]),
    contact: await one('select account_id, version, updated_at from rock.contact where id = $1', [contact]),
    audits: (await one("select count(*)::int as n from rock.audit_event where action = 'account.merge' and object_id = $1", [primary])).n,
    events: (await one("select count(*)::int as n from rock.outbox_event where event_type = 'account.merged' and aggregate_id = $1", [primary])).n,
  });
  const before = await state();
  let renewed!: ReturnType<typeof call>; let merged!: ReturnType<typeof merge>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    // The new contract's tenant is checked before its account, so the renewal stops here holding only the old contract.
    await q('select id from rock.tenant where id = $1 for update', [TENANT]);
    renewed = renew(contract);
    let renewPid: number | undefined;
    await until('the renewal waits for the tenant', async () => { [renewPid] = await blockedBy(pid); return renewPid !== undefined; });
    merged = merge('account', primary, [dup]);
    await until('the merge waits for the renewal', async () => (await blockedBy(renewPid!)).length === 1);
  });
  const [renewResult, mergeResult] = await Promise.all([renewed, merged]);
  assert.equal(renewResult.status, 201, JSON.stringify(renewResult.body));
  assert.equal(mergeResult.status, 409, JSON.stringify(mergeResult.body));
  assert.deepEqual([mergeResult.body.code, mergeResult.body.error], ['ACCOUNT_MERGE_CONFLICT', 'ほかの操作と重なったため統合できませんでした。もう一度お試しください。']);
  assert.deepEqual(await state(), before);
  assert.deepEqual([before.audits, before.events], [0, 0]);
  const both = [contract, renewResult.body.id].sort();
  assert.deepEqual(await contractsOf(dup), both);

  const retried = await merge('account', primary, [dup]);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual([await contractsOf(primary), await contractsOf(dup)], [both, []]);
});

test('a contract renewal that overlaps with a running account merge does not deadlock or stay on the duplicate', async () => {
  const [primary, dup] = [await newAccount('統合先行競合 統合先'), await newAccount('統合先行競合 統合元')];
  const contact = await newContact(dup, '統合先行競合 担当');
  const contract = await newContract(dup, '統合先行競合 契約');
  let renewed!: ReturnType<typeof call>; let merged!: ReturnType<typeof merge>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    // Contacts are the first rows the merge moves, so it stops here with its accounts locked.
    await q('select id from rock.contact where id = $1 for update', [contact]);
    merged = merge('account', primary, [dup]);
    let mergePid: number | undefined;
    await until('the merge waits for the contact', async () => { [mergePid] = await blockedBy(pid); return mergePid !== undefined; });
    renewed = renew(contract);
    await until('the renewal waits for the merge', async () => (await blockedBy(mergePid!)).length === 1);
  });
  const [mergeResult, renewResult] = await Promise.all([merged, renewed]);
  assert.equal(mergeResult.status, 200, JSON.stringify(mergeResult.body));
  // The merge moved the contract and raised its version, so the renewal is told to reload instead of being aborted by the database.
  assert.equal(renewResult.status, 409, JSON.stringify(renewResult.body));
  assert.deepEqual([await contractsOf(primary), await contractsOf(dup)], [[contract], []]);
  assert.equal((await renew(contract)).status, 201);
  assert.deepEqual([(await contractsOf(primary)).length, await contractsOf(dup)], [2, []]);
});

const newCustomObject = async (key: string, fields: [key: string, type: string][]) => {
  const created = await call(USER.director, 'POST', '/custom-objects', { key, label: key, visibilityScope: 'tenant_wide' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const ids: Record<string, string> = {};
  for (const [fieldKey, type] of fields) {
    const field = await call(USER.director, 'POST', `/custom-objects/${key}/fields`, { key: fieldKey, label: fieldKey, type });
    assert.equal(field.status, 201, JSON.stringify(field.body));
    ids[fieldKey] = field.body.id;
  }
  return { id: created.body.id as string, fields: ids };
};
const newRecord = async (key: string, name: string, values: Record<string, unknown>): Promise<string> => {
  const r = await call(USER.aoki, 'POST', `/custom-objects/${key}/records`, { name, values });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
};
// Saves waiting for the same row queue behind each other, so blockedBy on the row's holder would see only the first.
const waiting = async (): Promise<number> => (await one('select count(*)::int as n from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0')).n;
const recordOf = (id: string) => one('select values, version from rock.custom_object_record where id = $1', [id]);

test('account merge moves custom object account lookups, leaving other field types and tenants alone', async () => {
  const [primary, dup1, dup2, other] = [await newAccount('参照付替 統合先'), await newAccount('参照付替 統合元1'), await newAccount('参照付替 統合元2'), await newAccount('参照付替 対象外')];
  const { fields } = await newCustomObject('merge_ref', [['buyer', 'lookup_account'], ['seller', 'lookup_account'], ['memo', 'text']]);
  const both = await newRecord('merge_ref', '両方の項目', { buyer: dup1, seller: dup2, memo: dup1 });
  const upper = await newRecord('merge_ref', '大文字の UUID', { buyer: dup1.toUpperCase(), seller: other });
  const textOnly = await newRecord('merge_ref', '文字列だけ', { memo: dup1, seller: other });
  const archived = await newRecord('merge_ref', 'アーカイブ済み', { buyer: dup2 });
  assert.equal((await call(USER.aoki, 'POST', `/custom-objects/merge_ref/records/${archived}/archive`, { version: 1 })).status, 200);
  // A disabled field keeps its values and can be enabled again.
  assert.equal((await call(USER.director, 'PATCH', `/custom-objects/merge_ref/fields/${fields.seller}`, { revision: 1, active: false })).status, 200);
  // The same key is an account lookup above but plain text here.
  await newCustomObject('merge_text', [['buyer', 'text']]);
  const sameKey = await newRecord('merge_text', '同じキーの文字列', { buyer: dup1 });
  // Another tenant with the same definition and the same UUID.
  const tenant2 = await idOf("insert into rock.tenant (id, name) values (gen_random_uuid(), '参照付替 別テナント') returning id");
  const def2 = await idOf("insert into rock.custom_object_def (tenant_id, key, label, plural_label, created_by) values ($1,'merge_ref','別','別',$2) returning id", [tenant2, USER.aoki]);
  await idOf("insert into rock.custom_object_field (tenant_id, object_def_id, key, label, type) values ($1,$2,'buyer','別','lookup_account') returning id", [tenant2, def2]);
  const foreign = await idOf("insert into rock.custom_object_record (tenant_id, object_def_id, name, owner_id, values, created_by) values ($1,$2,'別',$3,jsonb_build_object('buyer',$4::text),$3) returning id", [tenant2, def2, USER.aoki, dup1]);

  const merged = await merge('account', primary, [dup1, dup2]);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.deepEqual(await recordOf(both), { values: { buyer: primary, seller: primary, memo: dup1 }, version: 2 });
  assert.deepEqual(await recordOf(upper), { values: { buyer: primary, seller: other }, version: 2 });
  assert.deepEqual(await recordOf(archived), { values: { buyer: primary }, version: 3 });
  assert.deepEqual(await recordOf(textOnly), { values: { memo: dup1, seller: other }, version: 1 });
  assert.deepEqual(await recordOf(sameKey), { values: { buyer: dup1 }, version: 1 });
  assert.deepEqual(await recordOf(foreign), { values: { buyer: dup1 }, version: 1 });

  const { counts } = merged.body;
  assert.equal(counts.customRecords, 3, 'records are counted once even when several fields move');
  assert.deepEqual((await one("select detail from rock.audit_event where action='account.merge' and object_id=$1", [primary])).detail.counts, counts);
  assert.deepEqual((await one("select payload from rock.outbox_event where event_type='account.merged' and aggregate_id=$1", [primary])).payload.counts, counts);
});

test('a custom record saved while an account merge is running never keeps the merged account', async () => {
  const [primary, dup] = [await newAccount('参照保存競合 統合先'), await newAccount('参照保存競合 統合元')];
  const contact = await newContact(dup, '参照保存競合 担当');
  await newCustomObject('merge_race', [['buyer', 'lookup_account'], ['memo', 'text']]);
  const empty = await newRecord('merge_race', '参照なし', {});
  const linked = await newRecord('merge_race', '参照あり', { buyer: dup });
  let merged!: ReturnType<typeof merge>; let created!: ReturnType<typeof call>; let updated!: ReturnType<typeof call>; let relinked!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    // Contacts are the first rows the merge moves, so it stops here with its accounts locked.
    await q('select id from rock.contact where id = $1 for update', [contact]);
    merged = merge('account', primary, [dup]);
    await until('the merge waits for the contact', async () => (await blockedBy(pid)).length === 1);
    let settled = 0; const count = () => { settled += 1; };
    created = call(USER.aoki, 'POST', '/custom-objects/merge_race/records', { name: '新規', values: { buyer: dup } });
    updated = call(USER.aoki, 'PATCH', `/custom-objects/merge_race/records/${empty}`, { version: 1, values: { buyer: dup } });
    // This one holds a record the merge is about to move, so locking the record before the account would deadlock.
    relinked = call(USER.aoki, 'PATCH', `/custom-objects/merge_race/records/${linked}`, { version: 1, values: { buyer: dup, memo: '更新' } });
    for (const save of [created, updated, relinked]) void save.then(count, count);
    await until('every save finishes or waits for the merge', async () => settled + (await waiting()) - 1 === 3);
  });
  const [mergeResult, ...saves] = await Promise.all([merged, created, updated, relinked]);
  assert.equal(mergeResult.status, 200, JSON.stringify(mergeResult.body));
  assert.deepEqual(saves.map((r) => r.status), [404, 404, 409], JSON.stringify(saves.map((r) => r.body)));
  assert.deepEqual(await rows("select id from rock.custom_object_record where values ->> 'buyer' = $1", [dup]), []);
  assert.deepEqual(await recordOf(empty), { values: {}, version: 1 });
  assert.deepEqual(await recordOf(linked), { values: { buyer: primary }, version: 2 });
});

test('an account merge waits for custom records that are being saved and then moves them', async () => {
  const [primary, dup] = [await newAccount('参照先行競合 統合先'), await newAccount('参照先行競合 統合元')];
  await newCustomObject('merge_wait', [['buyer', 'lookup_account'], ['memo', 'text']]);
  const empty = await newRecord('merge_wait', '参照なし', {});
  const linked = await newRecord('merge_wait', '参照あり', { buyer: dup });
  let merged!: ReturnType<typeof merge>; let updated!: ReturnType<typeof call>; let noted!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    // Both saves stop at their record: the first with the account locked, the second without, as it does not send a lookup.
    await q('select id from rock.custom_object_record where id = any($1::uuid[]) for update', [[empty, linked]]);
    updated = call(USER.aoki, 'PATCH', `/custom-objects/merge_wait/records/${empty}`, { version: 1, values: { buyer: dup } });
    await until('the lookup save waits for its record', async () => (await blockedBy(pid)).length === 1);
    noted = call(USER.aoki, 'PATCH', `/custom-objects/merge_wait/records/${linked}`, { version: 1, values: { memo: '更新' } });
    await until('the other save waits for its record', async () => (await blockedBy(pid)).length === 2);
    let mergeDone = false;
    merged = merge('account', primary, [dup]);
    void merged.finally(() => { mergeDone = true; });
    await until('the merge finishes or waits', async () => mergeDone || (await waiting()) === 3);
  });
  const [mergeResult, ...saves] = await Promise.all([merged, updated, noted]);
  assert.deepEqual([mergeResult.status, ...saves.map((r) => r.status)], [200, 200, 200], JSON.stringify([mergeResult.body, ...saves.map((r) => r.body)]));
  assert.equal(mergeResult.body.counts.customRecords, 2);
  assert.deepEqual(await recordOf(empty), { values: { buyer: primary }, version: 3 });
  assert.deepEqual(await recordOf(linked), { values: { buyer: primary, memo: '更新' }, version: 3 });
});

test('deleting a custom field while an account merge moves the same records does not deadlock', async () => {
  const [primary, dup] = [await newAccount('項目削除競合 統合先'), await newAccount('項目削除競合 統合元')];
  const { id: defId, fields } = await newCustomObject('merge_strip', [['buyer', 'lookup_account'], ['memo', 'text']]);
  // Both the storage order and the index on updated_at run opposite to the ids, so a deletion that follows either would lock the records the other way round.
  const [low, high] = ['00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000202'];
  for (const [id, age] of [[high, '1 hour'], [low, '2 hours']]) await idOf("insert into rock.custom_object_record (id, tenant_id, object_def_id, name, owner_id, values, created_by, updated_at) values ($1,$2,$3,'項目削除競合',$4,jsonb_build_object('buyer',$5::text,'memo','削除対象'),$4,now() - $6::interval) returning id", [id, TENANT, defId, USER.aoki, dup, age]);
  let merged!: ReturnType<typeof merge>; let deleted!: ReturnType<typeof call>;
  await db.write(async (q) => {
    const pid = await pidOf(q);
    await q('select id from rock.custom_object_record where id = $1 for update', [low]);
    merged = merge('account', primary, [dup]);
    await until('the merge waits for the first record', async () => (await blockedBy(pid)).length === 1);
    deleted = call(USER.director, 'DELETE', `/custom-objects/merge_strip/fields/${fields.memo}`);
    await until('the deletion waits too', async () => (await waiting()) === 2);
  });
  const [mergeResult, deleteResult] = await Promise.all([merged, deleted]);
  assert.deepEqual([mergeResult.status, deleteResult.status], [200, 200], JSON.stringify([mergeResult.body, deleteResult.body]));
  for (const id of [low, high]) assert.deepEqual((await recordOf(id)).values, { buyer: primary }, id);
});

/** An app that stops in its first write statement matching `sql`, right after running it and keeping its locks, until `release` is called. */
function pausedAfter(sql: RegExp) {
  let reached = false; let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const appDb = db.app!;
  const write: typeof appDb.write = (fn) => appDb.write((q) => fn(async (text, params) => {
    const result = await q(text, params);
    if (!reached && sql.test(text)) { reached = true; await gate; }
    return result;
  }));
  return { app: createApp({ ...db, app: { ...appDb, write } }), reached: () => reached, release };
}
/** Runs `during` while `paused` is stopped, and always lets it go on afterwards. */
async function whilePaused(paused: ReturnType<typeof pausedAfter>, during: () => Promise<void>) {
  try { await until('the paused request reaches its statement', paused.reached); await during(); } finally { paused.release(); }
}

test('a save that read a text field before it was recreated as an account lookup cannot store a merged account', async () => {
  for (const method of ['POST', 'PATCH'] as const) {
    const [primary, dup] = [await newAccount(`項目再作成 統合先 ${method}`), await newAccount(`項目再作成 統合元 ${method}`)];
    const key = `merge_retype_${method.toLowerCase()}`;
    const { id: defId, fields } = await newCustomObject(key, [['buyer', 'text']]);
    const record = await newRecord(key, '既存', {});
    const paused = pausedAfter(/from rock\.custom_object_field/);
    const saved = method === 'POST'
      ? call(USER.aoki, 'POST', `/custom-objects/${key}/records`, { name: '新規', values: { buyer: dup } }, paused.app)
      : call(USER.aoki, 'PATCH', `/custom-objects/${key}/records/${record}`, { version: 1, values: { buyer: dup } }, paused.app);
    let changesDone = false; let changes!: Promise<number[]>;
    await whilePaused(paused, async () => {
      changes = (async () => [
        (await call(USER.director, 'DELETE', `/custom-objects/${key}/fields/${fields.buyer}`)).status,
        (await call(USER.director, 'POST', `/custom-objects/${key}/fields`, { key: 'buyer', label: 'buyer', type: 'lookup_account' })).status,
        (await merge('account', primary, [dup])).status,
      ])().finally(() => { changesDone = true; });
      await until('the field changes and the merge finish or wait for the save', async () => changesDone || (await waiting()) === 1);
    });
    assert.deepEqual([(await saved).status, await changes], [method === 'POST' ? 201 : 200, [200, 201, 200]], method);
    assert.deepEqual(await rows("select name, values from rock.custom_object_record where object_def_id = $1 and values ->> 'buyer' = $2", [defId, dup]), [], method);
  }
});

test('deleting a custom field does not deadlock with a merge when another save adds the field to an earlier record', async () => {
  const [primary, dup] = [await newAccount('項目追加競合 統合先'), await newAccount('項目追加競合 統合元')];
  const { id: defId, fields } = await newCustomObject('merge_added', [['buyer', 'lookup_account'], ['memo', 'text']]);
  const [low, high] = ['00000000-0000-4000-8000-000000000211', '00000000-0000-4000-8000-000000000212'];
  for (const [id, values] of [[low, { buyer: dup }], [high, { buyer: dup, memo: '削除対象' }]] as const) await idOf("insert into rock.custom_object_record (id, tenant_id, object_def_id, name, owner_id, values, created_by) values ($1,$2,$3,'項目追加競合',$4,$5::jsonb,$4) returning id", [id, TENANT, defId, USER.aoki, JSON.stringify(values)]);
  // The deletion stops after locking the records that have the field, which is only the later one.
  const paused = pausedAfter(/from rock\.custom_object_record[\s\S]*for update/);
  const deleted = call(USER.director, 'DELETE', `/custom-objects/merge_added/fields/${fields.memo}`, undefined, paused.app);
  let saveDone = false; let saved!: ReturnType<typeof call>; let merged!: ReturnType<typeof merge>;
  await whilePaused(paused, async () => {
    saved = call(USER.aoki, 'PATCH', `/custom-objects/merge_added/records/${low}`, { version: 1, values: { memo: '追加' } });
    void saved.finally(() => { saveDone = true; });
    await until('the save finishes or waits for the deletion', async () => saveDone || (await waiting()) === 1);
    merged = merge('account', primary, [dup]);
    await until('the merge waits for the later record', async () => (await waiting()) === (saveDone ? 1 : 2));
  });
  const [deleteResult, mergeResult, saveResult] = await Promise.all([deleted, merged, saved]);
  assert.deepEqual([deleteResult.status, mergeResult.status], [200, 200], JSON.stringify([deleteResult.body, mergeResult.body]));
  // The field is gone; the save hears about that or, if the merge moved the record first, about the newer version.
  assert.ok([409, 422].includes(saveResult.status), JSON.stringify(saveResult.body));
  for (const id of [low, high]) assert.deepEqual((await recordOf(id)).values, { buyer: primary }, id);
});

const newUser = (name: string) => idOf("insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort) select gen_random_uuid(), tenant_id, role_id, $2, gen_random_uuid() || '@example.test', '営業', true, 99 from rock.app_user where id = $1 returning id", [USER.aoki, name]);
const ownAccount = (ownerId: string, name: string) => idOf('insert into rock.account (tenant_id, owner_id, name) values ($1,$2,$3) returning id', [TENANT, ownerId, name]);

test('a handover, an account merge and a custom record change by the previous owner do not deadlock', async () => {
  await newCustomObject('merge_handover', [['buyer', 'lookup_account'], ['memo', 'text']]);
  for (const action of ['update', 'archive'] as const) {
    const [from, to] = [await newUser(`引継元 ${action}`), await newUser(`引継先 ${action}`)];
    const [primary, dup] = [await ownAccount(from, `三者競合 統合先 ${action}`), await ownAccount(from, `三者競合 統合元 ${action}`)];
    // Saved by someone else, so that the change below sets a new updated_by, which is what makes the database check the user.
    const created = await call(USER.director, 'POST', '/custom-objects/merge_handover/records', { name: '三者競合', ownerId: from, values: { buyer: dup } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const path = `/custom-objects/merge_handover/records/${created.body.id}`;
    // record (held by the change) <- merge (holds the accounts) <- handover (holds the users) <- the change, once it checks updated_by
    const paused = pausedAfter(/from rock\.custom_object_record[\s\S]*for update/);
    const changed = action === 'update'
      ? call(from, 'PATCH', path, { version: 1, values: { memo: '更新' } }, paused.app)
      : call(from, 'POST', `${path}/archive`, { version: 1 }, paused.app);
    let merged!: ReturnType<typeof merge>; let handedOver!: ReturnType<typeof call>;
    await whilePaused(paused, async () => {
      merged = merge('account', primary, [dup]);
      await until('the merge waits for the record', async () => (await waiting()) === 1);
      handedOver = call(USER.director, 'POST', '/admin/handover', { fromUserId: from, toUserId: to, resources: ['accounts'], includeClosed: false });
      await until('the handover waits for the merge', async () => (await waiting()) === 2);
    });
    const results = await Promise.all([changed, merged, handedOver]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200], JSON.stringify([action, results.map((r) => r.body)]));
    assert.deepEqual(await recordOf(created.body.id), { values: action === 'update' ? { buyer: primary, memo: '更新' } : { buyer: primary }, version: 3 });
    assert.equal((await one('select owner_id from rock.account where id = $1', [primary])).owner_id, to);
  }
});

test('a handover never moves a task added after its check whose deal the new owner cannot see', async () => {
  const [from, to] = [await newUser('引継元 タスク'), await newUser('引継先 タスク')];
  const account = await ownAccount(from, 'タスク追加競合');
  const deal = await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1,$2,$3,'タスク追加競合','discovery',1000000,'2027-01-20') returning id", [TENANT, account, from]);
  const paused = pausedAfter(/from rock\.task/);
  // Deals are not handed over, so the check would refuse the task if it were there already.
  const handedOver = call(USER.director, 'POST', '/admin/handover', { fromUserId: from, toUserId: to, resources: ['tasks'], includeClosed: false }, paused.app);
  let created!: ReturnType<typeof call>; let createDone = false;
  await whilePaused(paused, async () => {
    created = call(from, 'POST', '/tasks', { title: '検査後に追加', dealId: deal });
    void created.finally(() => { createDone = true; });
    await until('the task is added or waits for the handover', async () => createDone || (await waiting()) === 1);
  });
  const [handover, task] = await Promise.all([handedOver, created]);
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.ok([200, 422].includes(handover.status), JSON.stringify(handover.body));
  assert.equal((await one('select assignee_id from rock.task where deal_id = $1', [deal])).assignee_id, from);
});

test('a handover never moves a task linked to a contact that was added after the contacts had moved', async () => {
  const [from, to] = [await newUser('引継元 担当者'), await newUser('引継先 担当者')];
  const account = await ownAccount(from, '担当者追加競合');
  const paused = pausedAfter(/update rock\.contact set owner_id/);
  const handedOver = call(USER.director, 'POST', '/admin/handover', { fromUserId: from, toUserId: to, resources: ['contacts', 'tasks'], includeClosed: false }, paused.app);
  let created!: ReturnType<typeof call>; let createDone = false;
  await whilePaused(paused, async () => {
    created = (async () => {
      const contact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name) values ($1,$2,$3,'移管後に追加') returning id", [TENANT, account, from]);
      return call(from, 'POST', '/tasks', { title: '移管後に追加', contactId: contact });
    })().finally(() => { createDone = true; });
    await until('the task is added or waits for the handover', async () => createDone || (await waiting()) === 1);
  });
  const [handover, task] = await Promise.all([handedOver, created]);
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.ok([200, 422].includes(handover.status), JSON.stringify(handover.body));
  const saved = await one('select t.assignee_id, c.owner_id from rock.task t join rock.contact c on c.id = t.contact_id where c.account_id = $1', [account]);
  assert.deepEqual(saved, { assignee_id: from, owner_id: from });
});
