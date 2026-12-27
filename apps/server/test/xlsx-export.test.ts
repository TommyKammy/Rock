import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import ExcelJS from 'exceljs';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { neutralizeExcelCell } from '../src/modules/xlsx-export.ts';

const DB = 'rock_mvp_test_xlsx_export';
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

test('neutralizeExcelCell prefixes formula-injection characters while preserving numbers and booleans', () => {
  assert.equal(neutralizeExcelCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(neutralizeExcelCell('+cmd|"/C calc"!A0'), "'+cmd|\"/C calc\"!A0");
  assert.equal(neutralizeExcelCell('-1+2'), "'-1+2");
  assert.equal(neutralizeExcelCell('@HYPERLINK("http://evil")'), "'@HYPERLINK(\"http://evil\")");
  assert.equal(neutralizeExcelCell('\tformula'), "'\tformula");
  assert.equal(neutralizeExcelCell(12345), 12345);
  assert.equal(neutralizeExcelCell(true), true);
});

test('xlsx export enforces export RBAC, neutralizes formulas, includes Japanese headers & custom fields, and audits', async () => {
  // Rep denied with 403 + denied audit across ALL 5 entities.
  for (const entity of ['deals', 'accounts', 'contacts', 'leads', 'quotes'] as const) {
    const repRes = await app.request(`/api/export/xlsx?entity=${entity}`, { headers: { 'x-rock-user': USER.aoki } });
    assert.equal(repRes.status, 403, `rep should be denied ${entity}`);
  }
  const deniedAudit = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'export.xlsx' and outcome = 'denied'",
    [TENANT],
  )))).rows[0].n;
  assert.equal(deniedAudit, 5);

  // Add custom field and seed a formula-like deal name.
  await app.request('/api/custom-fields', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
    body: JSON.stringify({ objectType: 'deal', key: 'segment', label: '顧客区分', type: 'text', required: false }),
  });
  const acc = (await (await app.request('/api/accounts', { headers: { 'x-rock-user': USER.east } })).json() as any[])[0];
  await app.request('/api/deals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.east },
    body: JSON.stringify({
      accountId: acc.id,
      name: '=HYPERLINK("https://evil.test","click")',
      stage: 'proposal',
      amount: 777000,
      closeDate: '2027-05-01',
      custom: { segment: '+ENTERPRISE' },
    }),
  });

  // Export deals as manager and parse workbook back with ExcelJS.
  const res = await app.request('/api/export/xlsx?entity=deals', { headers: { 'x-rock-user': USER.east } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok((res.headers.get('content-disposition') ?? '').endsWith('.xlsx"'));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await res.arrayBuffer());
  const sheet = wb.getWorksheet('商談');
  assert.ok(sheet, 'missing 商談 worksheet');
  const headers = (sheet.getRow(1).values as any[]).slice(1);
  assert.ok(headers.includes('商談名'));
  assert.ok(headers.includes('顧客区分'));
  assert.ok(wb.getWorksheet('概要'), 'missing 概要 metadata worksheet');

  let foundFormulaRow = false;
  sheet.eachRow((row, num) => {
    if (num === 1) return;
    const nameVal = String(row.getCell(1).value ?? '');
    if (nameVal.includes('HYPERLINK')) {
      foundFormulaRow = true;
      assert.equal(nameVal.startsWith("'="), true, `expected neutralized formula, got ${nameVal}`);
      assert.equal(typeof row.getCell(5).value, 'number');
      assert.equal(row.getCell(5).value, 777000);
      const segIdx = headers.indexOf('顧客区分') + 1;
      assert.equal(String(row.getCell(segIdx).value), "'+ENTERPRISE");
    }
  });
  assert.equal(foundFormulaRow, true, 'formula row not found in xlsx');

  // All other supported entities export cleanly.
  for (const entity of ['accounts', 'contacts', 'leads', 'quotes'] as const) {
    const r = await app.request(`/api/export/xlsx?entity=${entity}`, { headers: { 'x-rock-user': USER.east } });
    assert.equal(r.status, 200, `${entity} xlsx export failed`);
  }

  const okAudit = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'export.xlsx' and outcome = 'success'",
    [TENANT],
  )))).rows[0].n;
  assert.equal(okAudit, 5);
});
