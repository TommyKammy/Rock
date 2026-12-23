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

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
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
