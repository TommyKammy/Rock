import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_step2a';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

function makeCorpNumber(body12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const digit = Number(body12[i]);
    const weight = (11 - i) % 2 === 0 ? 1 : 2;
    sum += digit * weight;
  }
  const check = 9 - (sum % 9);
  return `${check}${body12}`;
}

test('customer master fields CRUD, corporate number check digit, and duplicate 409 conflict', async () => {
  const validCorp1 = makeCorpNumber('010001008846');
  const validCorp2 = makeCorpNumber('020001012345');
  const badCorp = `${(Number(validCorp1[0]) + 1) % 9}${validCorp1.slice(1)}`;

  // Invalid format / check digit rejected with 422
  const badFormat = await api(USER.east, 'POST', '/accounts', {
    name: '不正桁株式会社',
    corporateNumber: '12345',
  });
  assert.equal(badFormat.status, 422);

  const badCheck = await api(USER.east, 'POST', '/accounts', {
    name: '不正チェック株式会社',
    corporateNumber: badCorp,
  });
  assert.equal(badCheck.status, 422);

  // Create account with full customer master fields
  const created = await api(USER.east, 'POST', '/accounts', {
    name: 'ステップ2aテスト株式会社',
    industry: 'IT',
    accountCode: 'CUST-2A-001',
    corporateNumber: validCorp1,
    customerType: 'customer',
    accountStatus: 'active',
    billingAddress: '東京都港区1-2-3 請求ビル',
    paymentTerms: '月末締め翌月末払い',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.account_code, 'CUST-2A-001');
  assert.equal(created.body.corporate_number, validCorp1);
  assert.equal(created.body.customer_type, 'customer');
  assert.equal(created.body.account_status, 'active');
  assert.equal(created.body.billing_address, '東京都港区1-2-3 請求ビル');
  assert.equal(created.body.payment_terms, '月末締め翌月末払い');

  // Detail & list expose the new fields
  const detail = await api(USER.east, 'GET', `/accounts/${created.body.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.account_code, 'CUST-2A-001');
  assert.equal(detail.body.corporate_number, validCorp1);
  assert.equal(detail.body.payment_terms, '月末締め翌月末払い');

  const list = await api(USER.east, 'GET', '/accounts');
  assert.equal(list.status, 200);
  const found = list.body.find((a: any) => a.id === created.body.id);
  assert.ok(found);
  assert.equal(found.account_code, 'CUST-2A-001');
  assert.equal(found.corporate_number, validCorp1);

  // Duplicate account_code (case-insensitive) -> 409 DUPLICATE_ACCOUNT_CODE
  const dupCode = await api(USER.east, 'POST', '/accounts', {
    name: '別会社コード重複株式会社',
    accountCode: 'cust-2a-001',
  });
  assert.equal(dupCode.status, 409);
  assert.equal(dupCode.body.code, 'DUPLICATE_ACCOUNT_CODE');

  // Duplicate corporate_number -> 409 DUPLICATE_CORPORATE_NUMBER
  const dupCorp = await api(USER.east, 'POST', '/accounts', {
    name: '別会社法人番号重複株式会社',
    corporateNumber: validCorp1,
  });
  assert.equal(dupCorp.status, 409);
  assert.equal(dupCorp.body.code, 'DUPLICATE_CORPORATE_NUMBER');

  // Update customer master fields
  const updated = await api(USER.east, 'PATCH', `/accounts/${created.body.id}`, {
    version: created.body.version,
    customerType: 'partner',
    accountStatus: 'inactive',
    corporateNumber: validCorp2,
    paymentTerms: '翌々月10日払い',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.customer_type, 'partner');
  assert.equal(updated.body.account_status, 'inactive');
  assert.equal(updated.body.corporate_number, validCorp2);
  assert.equal(updated.body.payment_terms, '翌々月10日払い');
});

test('account CSV import accepts customer master fields and duplicate detection matches NFKC account_code', async () => {
  const corp = makeCorpNumber('030001055512');
  const csv = [
    '取引先名,業種,顧客コード,法人番号,顧客区分,取引ステータス,請求先住所,支払条件',
    `CSV取込テスト社,製造,CUST-CSV-01,${corp},既存顧客,取引中,大阪府大阪市1-1-1,月末締め翌月末`,
    `重複コードテスト社,製造,CUST-CSV-01,,見込み,有効,,`,
  ].join('\n');

  const dry = await api(USER.east, 'POST', '/imports/accounts', { csv, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.total, 2);
  assert.equal(dry.body.imported, 1);
  assert.equal(dry.body.skipped, 1);

  const imported = await api(USER.east, 'POST', '/imports/accounts', { csv, dryRun: false });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.imported, 1);

  // Full-width account code bypasses ASCII lower() unique index, so /duplicates surfaces it via NFKC normalization.
  const fw = await api(USER.east, 'POST', '/accounts', {
    name: '全角コード社',
    accountCode: 'ＣＵＳＴ-CSV-01',
  });
  assert.equal(fw.status, 201);

  const dups = await api(USER.east, 'GET', '/duplicates');
  assert.equal(dups.status, 200);
  const codeGroup = dups.body.groups.find((g: any) => g.entity === 'account' && g.match === 'account_code' && g.key === 'cust-csv-01');
  assert.ok(codeGroup, 'expected duplicate group on NFKC-normalized account_code');
  assert.equal(codeGroup.records.length, 2);
});

test('product default_tax_rate_bp inherits into quote lines and product CSV import is admin-only', async () => {
  // Rep and manager denied for product CSV import
  const prodCsv = [
    '商品コード,商品名,カテゴリ,単位,定価,既定税率,説明,有効',
    'PRD-CSV-10,標準サポート年額,保守,年,120000,10,年額保守パック,true',
    'PRD-CSV-08,軽減税率サンプル,物販,個,1000,8,軽減税率対象,true',
  ].join('\n');

  const repDenied = await api(USER.aoki, 'POST', '/imports/products', { csv: prodCsv, dryRun: false });
  assert.equal(repDenied.status, 403);
  const mgrDenied = await api(USER.east, 'POST', '/imports/products', { csv: prodCsv, dryRun: false });
  assert.equal(mgrDenied.status, 403);

  // Admin can import products
  const admImp = await api(USER.director, 'POST', '/imports/products', { csv: prodCsv, dryRun: false });
  assert.equal(admImp.status, 200);
  assert.equal(admImp.body.imported, 2);

  // Verify denied audits were recorded for product import attempts
  const audits = await api(USER.director, 'GET', '/audit?action=product.import&outcome=denied');
  assert.equal(audits.status, 200);
  assert.ok(audits.body.length >= 2, 'expected denied audit entries for rep/manager product import');

  const products = await api(USER.aoki, 'GET', '/products');
  assert.equal(products.status, 200);
  const p10 = products.body.find((p: any) => p.code === 'PRD-CSV-10');
  const p08 = products.body.find((p: any) => p.code === 'PRD-CSV-08');
  assert.equal(p10.default_tax_rate_bp, 1000);
  assert.equal(p08.default_tax_rate_bp, 800);

  // Create quote omitting taxRatePercent on line 1 (inherits 10%) and overriding line 2 (0% overrides 8%)
  const deal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);
  assert.ok(deal);

  const quote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '既定税率テスト見積',
    lines: [
      { productId: p10.id, quantity: 1 },
      { productId: p08.id, quantity: 1, taxRatePercent: 0 },
    ],
  });
  assert.equal(quote.status, 201);
  assert.equal(quote.body.lines[0].tax_rate_bp, 1000);
  assert.equal(quote.body.lines[1].tax_rate_bp, 0);
  assert.equal(quote.body.tax_total, 12000);
  assert.equal(quote.body.grand_total, 133000);
});

test('stage checklist config, deal checklist RBAC (owner/write-shared vs read-shared/invisible), and audit logging', async () => {
  // Rep cannot configure pipeline
  const repPipe = await api(USER.aoki, 'POST', '/pipelines', {
    name: 'Rep Forbidden Pipe',
    stages: [{ key: 'contact', label: '接触', category: 'open', probability: 10, sort: 0 }],
  });
  assert.equal(repPipe.status, 403);

  // Manager creates pipeline with checklistItems on discovery
  const pipe = await api(USER.east, 'POST', '/pipelines', {
    name: 'チェックリスト検証パイプライン',
    isDefault: false,
    stages: [
      {
        key: 'contact',
        label: '初回接触',
        category: 'open',
        probability: 10,
        sort: 0,
        checklistItems: [
          { id: 'c1', label: '決裁者を確認する', required: true },
          { id: 'c2', label: '課題をメモする', required: false },
        ],
      },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 1 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 2 },
    ],
  });
  assert.equal(pipe.status, 201);
  assert.equal(pipe.body.stages[0].checklistItems.length, 2);

  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const deal = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id,
    pipelineId: pipe.body.id,
    name: 'チェックリスト対象商談',
    stage: 'contact',
    amount: 500000,
    closeDate: '2027-09-01',
  });
  assert.equal(deal.status, 201);

  // Owner reads and updates checklist
  const cl0 = await api(USER.aoki, 'GET', `/deals/${deal.body.id}/checklist`);
  assert.equal(cl0.status, 200);
  assert.equal(cl0.body.totalCount, 2);
  assert.equal(cl0.body.completedCount, 0);

  const put1 = await api(USER.aoki, 'PUT', `/deals/${deal.body.id}/checklist/c1`, { checked: true, stage: 'contact' });
  assert.equal(put1.status, 200);
  assert.equal(put1.body.checked, true);

  // Another user without visibility gets 404 on both GET and PUT
  const outsiderGet = await api(USER.west, 'GET', `/deals/${deal.body.id}/checklist`);
  assert.equal(outsiderGet.status, 404);
  const outsiderPut = await api(USER.west, 'PUT', `/deals/${deal.body.id}/checklist/c2`, { checked: true, stage: 'contact' });
  assert.equal(outsiderPut.status, 404);

  // Share with USER.hayase as read-only: can GET, cannot PUT (404 from dealForUpdate)
  const shareRead = await api(USER.aoki, 'POST', `/deals/${deal.body.id}/team`, {
    userId: USER.hayase,
    role: 'viewer',
    accessLevel: 'read',
  });
  assert.equal(shareRead.status, 201);
  const readSharedGet = await api(USER.hayase, 'GET', `/deals/${deal.body.id}/checklist`);
  assert.equal(readSharedGet.status, 200);
  assert.equal(readSharedGet.body.completedCount, 1);
  const readSharedPut = await api(USER.hayase, 'PUT', `/deals/${deal.body.id}/checklist/c2`, { checked: true, stage: 'contact' });
  assert.equal(readSharedPut.status, 404);

  // Share with USER.fujino as write: can PUT
  const shareWrite = await api(USER.aoki, 'POST', `/deals/${deal.body.id}/team`, {
    userId: USER.fujino,
    role: 'co_owner',
    accessLevel: 'write',
  });
  assert.equal(shareWrite.status, 201);
  const writeSharedPut = await api(USER.fujino, 'PUT', `/deals/${deal.body.id}/checklist/c2`, { checked: true, stage: 'contact' });
  assert.equal(writeSharedPut.status, 200);
  assert.equal(writeSharedPut.body.checked, true);

  const clFinal = await api(USER.aoki, 'GET', `/deals/${deal.body.id}/checklist`);
  assert.equal(clFinal.status, 200);
  assert.equal(clFinal.body.completedCount, 2);

  // Verify audit event for checklist update exists
  const auditRes = await api(USER.director, 'GET', `/audit?action=deal.checklist_update&objectId=${deal.body.id}`);
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.body.length >= 2, 'expected deal.checklist_update audit logs');
});

test('bulk UNNEST CSV import handles 1,200 products, rejects 2,501 rows, and emits batched per-row account events', async () => {
  const prodLines = ['商品コード,商品名,定価,既定税率'];
  for (let i = 1; i <= 1200; i += 1) {
    prodLines.push(`BULK-P-${String(i).padStart(4, '0')},一括製品${i},${i * 100},10`);
  }
  const bulkProd = await api(USER.director, 'POST', '/imports/products', { csv: prodLines.join('\n'), dryRun: false });
  assert.equal(bulkProd.status, 200);
  assert.equal(bulkProd.body.total, 1200);
  assert.equal(bulkProd.body.imported, 1200);
  assert.equal(bulkProd.body.skipped, 0);

  const prodCount = await db.read(async (q) => Number((await q("select count(*)::int as n from rock.product where code like 'BULK-P-%'")).rows[0].n));
  assert.equal(prodCount, 1200);

  const tooManyLines = ['商品コード,商品名,定価'];
  for (let i = 1; i <= 2501; i += 1) {
    tooManyLines.push(`OVER-${i},超過${i},100`);
  }
  const overRes = await api(USER.director, 'POST', '/imports/products', { csv: tooManyLines.join('\n'), dryRun: true });
  assert.equal(overRes.status, 422);

  // Bulk import 120 accounts: emits both summary accounts.imported and all 120 batched account.created events.
  const beforeSummary = await db.read(async (q) => Number((await q("select count(*)::int as n from rock.outbox_event where event_type = 'accounts.imported'")).rows[0].n));
  const beforePerRow = await db.read(async (q) => Number((await q("select count(*)::int as n from rock.outbox_event where event_type = 'account.created' and payload->>'source' = 'import'")).rows[0].n));

  const accLines = ['取引先名,業種,顧客コード'];
  for (let i = 1; i <= 120; i += 1) {
    accLines.push(`一括取引先テスト${String(i).padStart(3, '0')},IT,BULK-A-${String(i).padStart(3, '0')}`);
  }
  const bulkAcc = await api(USER.east, 'POST', '/imports/accounts', { csv: accLines.join('\n'), dryRun: false });
  assert.equal(bulkAcc.status, 200);
  assert.equal(bulkAcc.body.total, 120);
  assert.equal(bulkAcc.body.imported, 120);

  const afterSummary = await db.read(async (q) => Number((await q("select count(*)::int as n from rock.outbox_event where event_type = 'accounts.imported'")).rows[0].n));
  const afterPerRow = await db.read(async (q) => Number((await q("select count(*)::int as n from rock.outbox_event where event_type = 'account.created' and payload->>'source' = 'import'")).rows[0].n));
  assert.equal(afterSummary, beforeSummary + 1);
  assert.equal(afterPerRow, beforePerRow + 120);
});

test('restoreAccount returns 409 when active account holds same code or corporate number', async () => {
  const corp = makeCorpNumber('040001099911');
  const a1 = await api(USER.east, 'POST', '/accounts', {
    name: '復元競合テスト元社',
    accountCode: 'RESTORE-DUP-01',
    corporateNumber: corp,
  });
  assert.equal(a1.status, 201);

  const archived = await api(USER.east, 'POST', `/accounts/${a1.body.id}/archive`, { version: a1.body.version });
  assert.equal(archived.status, 200);

  const a2 = await api(USER.east, 'POST', '/accounts', {
    name: '復元競合テスト新社（コード一致）',
    accountCode: 'RESTORE-DUP-01',
  });
  assert.equal(a2.status, 201);

  const conflictCode = await api(USER.east, 'POST', `/accounts/${a1.body.id}/restore`, { version: a1.body.version + 1 });
  assert.equal(conflictCode.status, 409);
  assert.equal(conflictCode.body.code, 'DUPLICATE_ACCOUNT_CODE');

  // Switch a2 off that code and claim corporateNumber instead
  const upd2 = await api(USER.east, 'PATCH', `/accounts/${a2.body.id}`, {
    version: a2.body.version,
    accountCode: 'RESTORE-OTHER-01',
    corporateNumber: corp,
  });
  assert.equal(upd2.status, 200);

  const conflictCorp = await api(USER.east, 'POST', `/accounts/${a1.body.id}/restore`, { version: a1.body.version + 1 });
  assert.equal(conflictCorp.status, 409);
  assert.equal(conflictCorp.body.code, 'DUPLICATE_CORPORATE_NUMBER');
});

test('cross-chunk dryRun duplicate detection carries hashed keys across chunks for accounts and leads', async () => {
  // Accounts: chunk 1 accepts new account, chunk 2 sees duplicate via priorKeys
  const accChunk1 = await api(USER.east, 'POST', '/imports/accounts', {
    csv: '取引先名,顧客コード\nチャンク重複社A,CHUNK-A-01',
    dryRun: true,
    trackDuplicates: true,
    priorKeys: [],
  });
  assert.equal(accChunk1.status, 200);
  assert.equal(accChunk1.body.imported, 1);
  assert.ok(Array.isArray(accChunk1.body.acceptedKeys) && accChunk1.body.acceptedKeys.length >= 2);

  const accChunk2 = await api(USER.east, 'POST', '/imports/accounts', {
    csv: '取引先名,顧客コード\nチャンク重複社A,CHUNK-A-01\nチャンク新規社B,CHUNK-B-01',
    dryRun: true,
    trackDuplicates: true,
    priorKeys: accChunk1.body.acceptedKeys,
  });
  assert.equal(accChunk2.status, 200);
  assert.equal(accChunk2.body.total, 2);
  assert.equal(accChunk2.body.imported, 1);
  assert.equal(accChunk2.body.skipped, 1);

  // Leads: chunk 1 accepts new lead, chunk 2 skips duplicate email & company+contact via priorKeys
  const leadChunk1 = await api(USER.east, 'POST', '/imports/leads', {
    csv: 'companyName,contactName,email\nチャンク商事,佐藤,chunk-lead@example.test',
    dryRun: true,
    trackDuplicates: true,
    priorKeys: [],
  });
  assert.equal(leadChunk1.status, 200);
  assert.equal(leadChunk1.body.imported, 1);
  assert.ok(Array.isArray(leadChunk1.body.acceptedKeys) && leadChunk1.body.acceptedKeys.length >= 2);

  const leadChunk2 = await api(USER.east, 'POST', '/imports/leads', {
    csv: 'companyName,contactName,email\n別会社,別担当,chunk-lead@example.test\nチャンク商事,佐藤,\n新規商事,鈴木,new-chunk@example.test',
    dryRun: true,
    trackDuplicates: true,
    priorKeys: leadChunk1.body.acceptedKeys,
  });
  assert.equal(leadChunk2.status, 200);
  assert.equal(leadChunk2.body.total, 3);
  assert.equal(leadChunk2.body.imported, 1);
  assert.equal(leadChunk2.body.skipped, 2);

  // Reject trackDuplicates/priorKeys when dryRun is false
  const bad = await api(USER.east, 'POST', '/imports/accounts', {
    csv: '取引先名\n不正指定社',
    dryRun: false,
    trackDuplicates: true,
  });
  assert.equal(bad.status, 422);
});

test('checklist completion binds pipeline_id on deals created without one so changing default pipeline never leaks completions', async () => {
  const pipeA = await api(USER.east, 'POST', '/pipelines', {
    name: '既定パイプラインA',
    isDefault: true,
    stages: [
      { key: 'contact', label: '初回接触A', category: 'open', probability: 10, sort: 0, checklistItems: [{ id: 'item_1', label: 'Aの確認項目' }] },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 1 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 2 },
    ],
  });
  assert.equal(pipeA.status, 201);

  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const importedDeal = await db.write(async (q) => (
    await q(
      `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, pipeline_id)
       values ((select tenant_id from rock.app_user where id = $1), $2, $1, 'パイプライン未設定商談', 'contact', 100000, '2027-10-01', null)
       returning id`,
      [USER.aoki, acc.id],
    )
  ).rows[0]);

  const put = await api(USER.aoki, 'PUT', `/deals/${importedDeal.id}/checklist/item_1`, { checked: true, stage: 'contact' });
  assert.equal(put.status, 200);
  assert.equal(put.body.checked, true);

  // Switch tenant default to pipeline B which also happens to define item_1 with a different label.
  const pipeB = await api(USER.east, 'POST', '/pipelines', {
    name: '既定パイプラインB',
    isDefault: true,
    stages: [
      { key: 'contact', label: '初回接触B', category: 'open', probability: 10, sort: 0, checklistItems: [{ id: 'item_1', label: 'Bの別確認項目' }] },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 1 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 2 },
    ],
  });
  assert.equal(pipeB.status, 201);

  const after = await api(USER.aoki, 'GET', `/deals/${importedDeal.id}/checklist`);
  assert.equal(after.status, 200);
  assert.equal(after.body.pipelineId, pipeA.body.id);
  assert.equal(after.body.items[0].label, 'Aの確認項目');
  assert.equal(after.body.items[0].checked, true);
});
