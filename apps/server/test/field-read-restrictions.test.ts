import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import ExcelJS from 'exceljs';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { OVERRIDABLE_FIELDS, invalidateTenantPolicy, type PolicyOverrides } from '../src/authz.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_field_read_restrictions';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let prevProposalsFlag: string | undefined;
let prevPublicApiFlag: string | undefined;
let prevMcpFlag: string | undefined;

before(async () => {
  prevProposalsFlag = process.env.ROCK_P0_3_PROPOSALS_ENABLED;
  prevPublicApiFlag = process.env.ROCK_PUBLIC_API_ENABLED;
  prevMcpFlag = process.env.ROCK_MCP_ENABLED;
  process.env.ROCK_P0_3_PROPOSALS_ENABLED = 'true';
  process.env.ROCK_PUBLIC_API_ENABLED = 'true';
  process.env.ROCK_MCP_ENABLED = 'true';
  enableSyntheticTestPolicy({ mcp: true });
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  invalidateTenantPolicy(TENANT);
  if (prevProposalsFlag === undefined) delete process.env.ROCK_P0_3_PROPOSALS_ENABLED;
  else process.env.ROCK_P0_3_PROPOSALS_ENABLED = prevProposalsFlag;
  if (prevPublicApiFlag === undefined) delete process.env.ROCK_PUBLIC_API_ENABLED;
  else process.env.ROCK_PUBLIC_API_ENABLED = prevPublicApiFlag;
  if (prevMcpFlag === undefined) delete process.env.ROCK_MCP_ENABLED;
  else process.env.ROCK_MCP_ENABLED = prevMcpFlag;
  clearTestPolicyEnv();
  await db.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await app.request('/api' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rock-user': user } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}

async function setOverrides(overrides: PolicyOverrides): Promise<void> {
  const cur = await call(USER.director, 'GET', '/admin/access-policy');
  assert.equal(cur.status, 200, cur.text);
  const put = await call(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: cur.body.policyRevision,
    overrides,
  });
  assert.equal(put.status, 200, put.text);
}

async function enableProposalsForTenant(): Promise<void> {
  const res = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'FIELD_RESTRICTION_TEST' });
  assert.equal(res.status, 200, res.text);
}

async function createDeal(owner: string, name: string, over: { nextStep?: string; nextStepDueDate?: string | null; lostReason?: string; stage?: string } = {}) {
  const account = (await db.read((q) => q('select id from rock.account where tenant_id=$1 limit 1', [TENANT]))).rows[0] as { id: string };
  return (await db.write((q) => q(
    `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, next_step_due_date, lost_reason, owner_id)
     values ($1,$2,$3,$4,1200000,current_date+30,$5,$6,$7,$8)
     returning id, version`,
    [TENANT, account.id, name, over.stage ?? 'discovery', over.nextStep ?? '', over.nextStepDueDate ?? null, over.lostReason ?? '', owner],
  ))).rows[0] as { id: string; version: number };
}

async function parseXlsxHeadersAndCells(user: string, entity: 'deals' | 'contacts') {
  const res = await app.request(`/api/export/xlsx?entity=${entity}`, {
    method: 'GET',
    headers: { 'x-rock-user': user },
  });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const sheet = wb.worksheets[0]!;
  const headers = (sheet.getRow(1).values as any[]).slice(1).map((v) => String(v ?? ''));
  const cellTexts: string[] = [];
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      if (cell.value !== null && cell.value !== undefined) cellTexts.push(String(cell.value));
    });
  });
  return { headers, allText: cellTexts.join('\n') };
}

const futureDay = (offsetDays: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

test('saved proposals enforce Deal.next_step read restriction across rep-only, manager-only, and both patterns', async () => {
  await setOverrides({});
  await enableProposalsForTenant();

  const due1 = futureDay(20);
  const due2 = futureDay(25);
  const taskDue = futureDay(15);

  const users = [
    { key: 'rep', id: USER.aoki, secretBase: '極秘ベースREP_9101', secretProp: '極秘提案REP_9102', taskTitle: '確認タスクREP_9103' },
    { key: 'manager', id: USER.east, secretBase: '極秘ベースMGR_9201', secretProp: '極秘提案MGR_9202', taskTitle: '確認タスクMGR_9203' },
    { key: 'admin', id: USER.director, secretBase: '極秘ベースADM_9301', secretProp: '極秘提案ADM_9302', taskTitle: '確認タスクADM_9303' },
  ] as const;

  const fixtures = new Map<string, { dealId: string; dealPropId: string; taskPropId: string; secretBase: string; secretProp: string; taskTitle: string }>();

  // Create proposals BEFORE applying any denyFields overrides.
  for (const u of users) {
    const deal = await createDeal(u.id, `提案制限検証_${u.key}`, { nextStep: u.secretBase, nextStepDueDate: due1 });
    const gen = await call(u.id, 'POST', `/deals/${deal.id}/proposals`, {
      text: `次回: ${u.secretProp}\n次の一手期限: ${due2}\nタスク[電話]: ${u.taskTitle} 期限: ${taskDue}`,
    });
    assert.equal(gen.status, 201, gen.text);
    const dealProp = gen.body.result.created.find((p: any) => p.effectKind === 'deal.update');
    const taskProp = gen.body.result.created.find((p: any) => p.effectKind === 'task.create');
    assert.ok(dealProp, `${u.key} deal.update proposal should exist`);
    assert.ok(taskProp, `${u.key} task.create proposal should exist`);
    fixtures.set(u.key, { dealId: deal.id, dealPropId: dealProp.id, taskPropId: taskProp.id, secretBase: u.secretBase, secretProp: u.secretProp, taskTitle: u.taskTitle });
  }

  const patterns: Array<{ label: string; overrides: PolicyOverrides; hiddenFor: Set<string> }> = [
    { label: 'rep only', overrides: { rep: { denyFields: { Deal: ['next_step'] } } }, hiddenFor: new Set(['rep']) },
    { label: 'manager only', overrides: { manager: { denyFields: { Deal: ['next_step'] } } }, hiddenFor: new Set(['manager']) },
    { label: 'both rep and manager', overrides: { rep: { denyFields: { Deal: ['next_step'] } }, manager: { denyFields: { Deal: ['next_step'] } } }, hiddenFor: new Set(['rep', 'manager']) },
  ];

  for (const pattern of patterns) {
    await setOverrides(pattern.overrides);
    for (const u of users) {
      const f = fixtures.get(u.key)!;
      const shouldHide = pattern.hiddenFor.has(u.key);

      const listRes = await call(u.id, 'GET', `/deals/${f.dealId}/proposals`);
      assert.equal(listRes.status, 200, `${pattern.label}/${u.key} list: ${listRes.text}`);
      const detailRes = await call(u.id, 'GET', `/proposals/${f.dealPropId}`);
      assert.equal(detailRes.status, 200, `${pattern.label}/${u.key} detail: ${detailRes.text}`);
      const taskRes = await call(u.id, 'GET', `/proposals/${f.taskPropId}`);
      assert.equal(taskRes.status, 200, `${pattern.label}/${u.key} task: ${taskRes.text}`);

      // task.create proposal remains readable regardless of Deal.next_step restriction.
      assert.equal(taskRes.body.proposedValues.title, f.taskTitle, `${pattern.label}/${u.key} task title visible`);

      if (shouldHide) {
        for (const [ep, text] of [['list', listRes.text], ['detail', detailRes.text]] as const) {
          assert.equal(text.includes(f.secretBase), false, `${pattern.label}/${u.key} ${ep} leaked base next_step`);
          assert.equal(text.includes(f.secretProp), false, `${pattern.label}/${u.key} ${ep} leaked proposed next_step`);
          assert.equal(text.includes(due1), false, `${pattern.label}/${u.key} ${ep} leaked current/base due date`);
          assert.equal(text.includes(due2), false, `${pattern.label}/${u.key} ${ep} leaked proposed due date`);
        }
        assert.deepEqual(listRes.body.currentValues, {});
        assert.deepEqual(listRes.body.hiddenCurrentFields, ['next_step', 'next_step_due_date']);
        const listDealProp = listRes.body.proposals.find((p: any) => p.id === f.dealPropId);
        assert.deepEqual(listDealProp.hiddenFields, ['next_step', 'next_step_due_date']);
        assert.deepEqual(listDealProp.baseValues, {});
        assert.deepEqual(listDealProp.proposedValues, {});
        assert.deepEqual(detailRes.body.hiddenFields, ['next_step', 'next_step_due_date']);
        assert.deepEqual(detailRes.body.baseValues, {});
        assert.deepEqual(detailRes.body.proposedValues, {});
      } else {
        assert.equal(listRes.body.currentValues.next_step, f.secretBase);
        assert.equal(listRes.body.currentValues.next_step_due_date, due1);
        assert.equal(listRes.body.hiddenCurrentFields, undefined);
        assert.equal(detailRes.body.baseValues.next_step, f.secretBase);
        assert.equal(detailRes.body.proposedValues.next_step, f.secretProp);
        assert.equal(detailRes.body.proposedValues.next_step_due_date, due2);
        assert.equal(detailRes.body.hiddenFields, undefined);
      }
    }
  }

  // When Deal.next_step is denied, generation responses must omit restricted values
  // across all role restriction patterns (reject response is checked below for rep).
  for (const pattern of patterns) {
    await setOverrides(pattern.overrides);
    for (const u of users) {
      const f = fixtures.get(u.key)!;
      const shouldHide = pattern.hiddenFor.has(u.key);

      // Case A: task proposal matching the deal's current next_step text.
      const genCurrent = await call(u.id, 'POST', `/deals/${f.dealId}/proposals`, {
        text: `タスク[電話]: ${f.secretBase} 期限: ${taskDue}`,
      });
      assert.equal(genCurrent.status, 201, `${pattern.label}/${u.key} current: ${genCurrent.text}`);
      const openDealA = genCurrent.body.openProposals.find((p: any) => p.id === f.dealPropId);
      assert.ok(openDealA);
      if (shouldHide) {
        assert.deepEqual(openDealA.hiddenFields, ['next_step', 'next_step_due_date']);
        assert.deepEqual(openDealA.baseValues, {});
        assert.deepEqual(openDealA.proposedValues, {});
        assert.equal(JSON.stringify(openDealA).includes(f.secretBase), false);
        assert.equal(JSON.stringify(openDealA).includes(f.secretProp), false);
        assert.equal(JSON.stringify(openDealA).includes(due1), false);
        assert.equal(JSON.stringify(openDealA).includes(due2), false);
        assert.equal(genCurrent.body.result.created.length, 1, `${pattern.label}/${u.key} current value must not suppress task proposal`);
      } else {
        assert.equal(openDealA.hiddenFields, undefined);
        assert.equal(openDealA.proposedValues.next_step, f.secretProp);
        assert.equal(genCurrent.body.result.created.length, 0, `${pattern.label}/${u.key} readable current value still deduplicates task`);
      }
      for (const created of genCurrent.body.result.created) {
        const rej = await call(u.id, 'POST', `/proposals/${created.id}/reject`, {});
        assert.equal(rej.status, 200, rej.text);
      }

      // Case B: task proposal matching the saved open proposal's next_step text.
      const genPending = await call(u.id, 'POST', `/deals/${f.dealId}/proposals`, {
        text: `タスク[電話]: ${f.secretProp} 期限: ${taskDue}`,
      });
      assert.equal(genPending.status, 201, `${pattern.label}/${u.key} pending: ${genPending.text}`);
      const openDealB = genPending.body.openProposals.find((p: any) => p.id === f.dealPropId);
      assert.ok(openDealB);
      if (shouldHide) {
        assert.deepEqual(openDealB.hiddenFields, ['next_step', 'next_step_due_date']);
        assert.equal(JSON.stringify(openDealB).includes(f.secretProp), false);
        assert.equal(genPending.body.result.created.length, 1, `${pattern.label}/${u.key} saved candidate must not suppress task proposal`);
      } else {
        assert.equal(openDealB.hiddenFields, undefined);
        assert.equal(genPending.body.result.created.length, 0, `${pattern.label}/${u.key} readable saved candidate still deduplicates task`);
      }
      for (const created of genPending.body.result.created) {
        const rej = await call(u.id, 'POST', `/proposals/${created.id}/reject`, {});
        assert.equal(rej.status, 200, rej.text);
      }
    }
  }

  await setOverrides({ rep: { denyFields: { Deal: ['next_step'] } } });
  const repF = fixtures.get('rep')!;
  const rejectRes = await call(USER.aoki, 'POST', `/proposals/${repF.dealPropId}/reject`, {});
  assert.equal(rejectRes.status, 200, rejectRes.text);
  assert.equal(rejectRes.text.includes(repF.secretBase), false);
  assert.equal(rejectRes.text.includes(repF.secretProp), false);
  assert.equal(rejectRes.text.includes(due1), false);
  assert.equal(rejectRes.text.includes(due2), false);
  assert.deepEqual(rejectRes.body.proposal.hiddenFields, ['next_step', 'next_step_due_date']);

  // Removing the restriction restores original stored values (DB row was never mutated).
  await setOverrides({});
  const restored = await call(USER.aoki, 'GET', `/proposals/${repF.dealPropId}`);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.baseValues.next_step, repF.secretBase);
  assert.equal(restored.body.proposedValues.next_step, repF.secretProp);
  assert.equal(restored.body.proposedValues.next_step_due_date, due2);
  assert.equal(restored.body.hiddenFields, undefined);
});

test('contact search omits restricted email/department across list, archived, v1 API, and views query', async () => {
  await setOverrides({});
  const account = (await db.read((q) => q('select id from rock.account where tenant_id=$1 limit 1', [TENANT]))).rows[0] as { id: string };

  const fixtures = [
    { key: 'rep', userId: USER.aoki, name: '検索対象REP花子', email: 'secret-rep-7711@example.invalid', dept: '特秘部門REP7711' },
    { key: 'manager', userId: USER.east, name: '検索対象MGR太郎', email: 'secret-mgr-8822@example.invalid', dept: '特秘部門MGR8822' },
    { key: 'admin', userId: USER.director, name: '検索対象ADM次郎', email: 'secret-adm-9933@example.invalid', dept: '特秘部門ADM9933' },
  ] as const;

  const tokens = new Map<string, string>();
  for (const f of fixtures) {
    // Active contact
    await db.write((q) => q(
      `insert into rock.contact (tenant_id, account_id, owner_id, name, department, email)
       values ($1,$2,$3,$4,$5,$6)`,
      [TENANT, account.id, f.userId, f.name, f.dept, f.email],
    ));
    // Archived contact
    await db.write((q) => q(
      `insert into rock.contact (tenant_id, account_id, owner_id, name, department, email, archived_at)
       values ($1,$2,$3,$4,$5,$6,now())`,
      [TENANT, account.id, f.userId, `${f.name}_ARC`, `${f.dept}_ARC`, `arc-${f.email}`],
    ));
    const tokRes = await call(USER.director, 'POST', '/tokens', {
      name: `search-check-${f.key}`,
      userId: f.userId,
      scopes: ['api:read'],
      expiresInDays: 7,
    });
    assert.equal(tokRes.status, 201, tokRes.text);
    tokens.set(f.key, tokRes.body.token);
  }

  const patterns: Array<{ label: string; overrides: PolicyOverrides; hiddenFor: Set<string> }> = [
    { label: 'rep only', overrides: { rep: { denyFields: { Contact: ['email', 'department'] } } }, hiddenFor: new Set(['rep']) },
    { label: 'manager only', overrides: { manager: { denyFields: { Contact: ['email', 'department'] } } }, hiddenFor: new Set(['manager']) },
    { label: 'both rep and manager', overrides: { rep: { denyFields: { Contact: ['email', 'department'] } }, manager: { denyFields: { Contact: ['email', 'department'] } } }, hiddenFor: new Set(['rep', 'manager']) },
  ];

  for (const pattern of patterns) {
    await setOverrides(pattern.overrides);
    for (const f of fixtures) {
      const hidden = pattern.hiddenFor.has(f.key);
      const emailPart = f.email.split('@')[0]!;
      const deptPart = f.dept;
      const bearer = { authorization: `Bearer ${tokens.get(f.key)!}` };

      // 1. /api/contacts?q=
      const listEmail = await call(f.userId, 'GET', `/contacts?q=${encodeURIComponent(emailPart)}`);
      const listDept = await call(f.userId, 'GET', `/contacts?q=${encodeURIComponent(deptPart)}`);
      const listName = await call(f.userId, 'GET', `/contacts?q=${encodeURIComponent(f.name)}`);
      assert.equal(listEmail.status, 200);
      assert.equal(listDept.status, 200);
      assert.equal(listName.status, 200);

      // 2. /api/contacts?archived=1&q=
      const arcEmail = await call(f.userId, 'GET', `/contacts?archived=1&q=${encodeURIComponent('arc-' + emailPart)}`);
      const arcDept = await call(f.userId, 'GET', `/contacts?archived=1&q=${encodeURIComponent(deptPart + '_ARC')}`);
      const arcName = await call(f.userId, 'GET', `/contacts?archived=1&q=${encodeURIComponent(f.name + '_ARC')}`);
      assert.equal(arcEmail.status, 200);
      assert.equal(arcDept.status, 200);
      assert.equal(arcName.status, 200);

      // 3. /api/v1/contacts?q=
      const v1Email = await call(null, 'GET', `/v1/contacts?q=${encodeURIComponent(emailPart)}`, undefined, bearer);
      const v1Dept = await call(null, 'GET', `/v1/contacts?q=${encodeURIComponent(deptPart)}`, undefined, bearer);
      const v1Name = await call(null, 'GET', `/v1/contacts?q=${encodeURIComponent(f.name)}`, undefined, bearer);
      assert.equal(v1Email.status, 200);
      assert.equal(v1Dept.status, 200);
      assert.equal(v1Name.status, 200);

      // 4. POST /api/views/query (contact search)
      const viewEmail = await call(f.userId, 'POST', '/views/query', { objectType: 'contact', search: emailPart });
      const viewName = await call(f.userId, 'POST', '/views/query', { objectType: 'contact', search: f.name });
      assert.equal(viewEmail.status, 200, viewEmail.text);
      assert.equal(viewName.status, 200, viewName.text);

      // Visible name always matches.
      assert.equal(listName.body.some((r: any) => r.name === f.name), true, `${pattern.label}/${f.key} list name`);
      assert.equal(arcName.body.some((r: any) => r.name === `${f.name}_ARC`), true, `${pattern.label}/${f.key} arc name`);
      assert.equal(v1Name.body.some((r: any) => r.name === f.name), true, `${pattern.label}/${f.key} v1 name`);
      assert.equal(viewName.body.items.some((r: any) => r.name === f.name), true, `${pattern.label}/${f.key} view name`);

      if (hidden) {
        assert.equal(listEmail.body.length, 0, `${pattern.label}/${f.key} list email oracle`);
        assert.equal(listDept.body.length, 0, `${pattern.label}/${f.key} list dept oracle`);
        assert.equal(arcEmail.body.length, 0, `${pattern.label}/${f.key} arc email oracle`);
        assert.equal(arcDept.body.length, 0, `${pattern.label}/${f.key} arc dept oracle`);
        assert.equal(v1Email.body.length, 0, `${pattern.label}/${f.key} v1 email oracle`);
        assert.equal(v1Dept.body.length, 0, `${pattern.label}/${f.key} v1 dept oracle`);
        assert.equal(viewEmail.body.items.length, 0, `${pattern.label}/${f.key} view email oracle`);
        assert.equal(listName.text.includes(f.email), false);
        assert.equal(listName.text.includes(f.dept), false);
      } else {
        assert.equal(listEmail.body.length >= 1, true, `${pattern.label}/${f.key} list email should match`);
        assert.equal(listDept.body.length >= 1, true, `${pattern.label}/${f.key} list dept should match`);
        assert.equal(arcEmail.body.length >= 1, true, `${pattern.label}/${f.key} arc email should match`);
        assert.equal(arcDept.body.length >= 1, true, `${pattern.label}/${f.key} arc dept should match`);
        assert.equal(v1Email.body.length >= 1, true, `${pattern.label}/${f.key} v1 email should match`);
        assert.equal(v1Dept.body.length >= 1, true, `${pattern.label}/${f.key} v1 dept should match`);
        assert.equal(viewEmail.body.items.length >= 1, true, `${pattern.label}/${f.key} view email should match`);
      }
    }
  }
});

test('semantic report activities counts exclude restricted Deal event kinds while keeping management_note excluded', async () => {
  await setOverrides({});
  const deal = await createDeal(USER.aoki, '履歴集計制限テスト');
  const eventKinds = ['management_note', 'next_step', 'lost_reason', 'contact', 'note'] as const;
  for (const kind of eventKinds) {
    await db.write((q) => q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, new_value)
       values ($1,$2,$3,$4,$5,$6)`,
      [TENANT, deal.id, USER.director, kind, `${kind}_body`, `${kind}_val`],
    ));
  }

  const queryTotal = async (userId: string) => {
    const r = await call(userId, 'POST', '/reports/semantic/query', {
      cube: 'activities',
      query: { measures: ['activities.count'], dimensions: [] },
    });
    assert.equal(r.status, 200, r.text);
    return Number(r.body.data[0]?.['activities.count'] ?? 0);
  };
  const queryByKind = async (userId: string) => {
    const r = await call(userId, 'POST', '/reports/semantic/query', {
      cube: 'activities',
      query: { measures: ['activities.count'], dimensions: ['activities.kind'] },
    });
    assert.equal(r.status, 200, r.text);
    const map = new Map<string, number>();
    for (const row of r.body.data) map.set(String(row['activities.kind']), Number(row['activities.count']));
    return map;
  };
  const queryFiltered = async (userId: string, kind: string) => {
    const r = await call(userId, 'POST', '/reports/semantic/query', {
      cube: 'activities',
      query: { measures: ['activities.count'], dimensions: [], filters: [{ member: 'activities.kind', operator: 'equals', values: [kind] }] },
    });
    assert.equal(r.status, 200, r.text);
    return Number(r.body.data[0]?.['activities.count'] ?? 0);
  };

  // Baseline (no overrides): management_note is always excluded even for admin and manager.
  const baseTotal = {
    rep: await queryTotal(USER.aoki),
    manager: await queryTotal(USER.east),
    admin: await queryTotal(USER.director),
  };
  const baseByKind = {
    rep: await queryByKind(USER.aoki),
    manager: await queryByKind(USER.east),
    admin: await queryByKind(USER.director),
  };
  for (const role of ['rep', 'manager', 'admin'] as const) {
    assert.equal(baseByKind[role].has('management_note'), false, `${role} baseline must exclude management_note`);
    assert.equal(await queryFiltered(role === 'rep' ? USER.aoki : role === 'manager' ? USER.east : USER.director, 'management_note'), 0);
    assert.equal((baseByKind[role].get('next_step') ?? 0) >= 1, true);
    assert.equal((baseByKind[role].get('lost_reason') ?? 0) >= 1, true);
    assert.equal((baseByKind[role].get('contact') ?? 0) >= 1, true);
  }

  const deniedFields = ['next_step', 'lost_reason', 'primary_contact_id'];
  const patterns: Array<{ label: string; overrides: PolicyOverrides; hiddenFor: Set<'rep' | 'manager' | 'admin'> }> = [
    { label: 'rep only', overrides: { rep: { denyFields: { Deal: deniedFields } } }, hiddenFor: new Set(['rep']) },
    { label: 'manager only', overrides: { manager: { denyFields: { Deal: deniedFields } } }, hiddenFor: new Set(['manager']) },
    { label: 'both', overrides: { rep: { denyFields: { Deal: deniedFields } }, manager: { denyFields: { Deal: deniedFields } } }, hiddenFor: new Set(['rep', 'manager']) },
  ];

  for (const pattern of patterns) {
    await setOverrides(pattern.overrides);
    for (const role of ['rep', 'manager', 'admin'] as const) {
      const uid = role === 'rep' ? USER.aoki : role === 'manager' ? USER.east : USER.director;
      const total = await queryTotal(uid);
      const byKind = await queryByKind(uid);
      assert.equal(byKind.has('management_note'), false, `${pattern.label}/${role} must keep management_note excluded`);

      if (pattern.hiddenFor.has(role)) {
        const expectedDropped = (baseByKind[role].get('next_step') ?? 0) + (baseByKind[role].get('lost_reason') ?? 0) + (baseByKind[role].get('contact') ?? 0);
        assert.equal(total, baseTotal[role] - expectedDropped, `${pattern.label}/${role} total count`);
        for (const k of ['next_step', 'lost_reason', 'contact']) {
          assert.equal(byKind.has(k), false, `${pattern.label}/${role} dimension should omit ${k}`);
          assert.equal(await queryFiltered(uid, k), 0, `${pattern.label}/${role} filtered count for ${k}`);
        }
      } else {
        assert.equal(total, baseTotal[role], `${pattern.label}/${role} unrestricted total must not change`);
        assert.equal(byKind.get('next_step'), baseByKind[role].get('next_step'));
        assert.equal(byKind.get('lost_reason'), baseByKind[role].get('lost_reason'));
        assert.equal(byKind.get('contact'), baseByKind[role].get('contact'));
      }
    }
  }
});

test('xlsx export omits headers and values of restricted Deal and Contact fields', async () => {
  await setOverrides({});
  const dealSecretNext = 'EXCEL秘匿次の一手_4401';
  const dealSecretLost = 'EXCEL秘匿失注理由_4402';
  const contactSecrets = {
    department: 'EXCEL秘匿部署_4403',
    title: 'EXCEL秘匿役職_4404',
    email: 'excel-secret-4405@example.invalid',
    phone: '03-9999-4406',
    mobile: '090-9999-4407',
  };

  await createDeal(USER.east, 'Excel制限検証商談', { stage: 'lost', nextStep: dealSecretNext, lostReason: dealSecretLost });
  const account = (await db.read((q) => q('select id from rock.account where tenant_id=$1 limit 1', [TENANT]))).rows[0] as { id: string };
  await db.write((q) => q(
    `insert into rock.contact (tenant_id, account_id, owner_id, name, department, title, email, phone, mobile)
     values ($1,$2,$3,'Excel制限検証担当者',$4,$5,$6,$7,$8)`,
    [TENANT, account.id, USER.east, contactSecrets.department, contactSecrets.title, contactSecrets.email, contactSecrets.phone, contactSecrets.mobile],
  ));

  // Unrestricted baseline for manager.
  const baseDeals = await parseXlsxHeadersAndCells(USER.east, 'deals');
  assert.ok(baseDeals.headers.includes('次の一手'));
  assert.ok(baseDeals.headers.includes('失注理由'));
  assert.ok(baseDeals.allText.includes(dealSecretNext));
  assert.ok(baseDeals.allText.includes(dealSecretLost));

  const baseContacts = await parseXlsxHeadersAndCells(USER.east, 'contacts');
  for (const h of ['部署', '役職', 'メール', '電話番号', '携帯電話']) {
    assert.ok(baseContacts.headers.includes(h), `baseline contacts missing ${h}`);
  }
  for (const v of Object.values(contactSecrets)) assert.ok(baseContacts.allText.includes(v));

  const deniedDeal = ['next_step', 'lost_reason'];
  const deniedContact = ['department', 'title', 'email', 'phone', 'mobile'];
  const dealHeaders = ['次の一手', '失注理由'];
  const contactHeaders = ['部署', '役職', 'メール', '電話番号', '携帯電話'];

  const patterns: Array<{ label: string; overrides: PolicyOverrides; managerHidden: boolean }> = [
    { label: 'rep only', overrides: { rep: { denyFields: { Deal: deniedDeal, Contact: deniedContact } } }, managerHidden: false },
    { label: 'manager only', overrides: { manager: { denyFields: { Deal: deniedDeal, Contact: deniedContact } } }, managerHidden: true },
    { label: 'both rep and manager', overrides: { rep: { denyFields: { Deal: deniedDeal, Contact: deniedContact } }, manager: { denyFields: { Deal: deniedDeal, Contact: deniedContact } } }, managerHidden: true },
  ];

  for (const pattern of patterns) {
    await setOverrides(pattern.overrides);

    // rep lacks export grant under every override pattern.
    for (const entity of ['deals', 'contacts'] as const) {
      const repRes = await app.request(`/api/export/xlsx?entity=${entity}`, {
        method: 'GET',
        headers: { 'x-rock-user': USER.aoki },
      });
      assert.equal(repRes.status, 403, `${pattern.label} rep ${entity} must be 403`);
    }

    const mgrDeals = await parseXlsxHeadersAndCells(USER.east, 'deals');
    const mgrContacts = await parseXlsxHeadersAndCells(USER.east, 'contacts');
    if (pattern.managerHidden) {
      for (const h of dealHeaders) assert.equal(mgrDeals.headers.includes(h), false, `${pattern.label} manager deals must omit ${h}`);
      assert.equal(mgrDeals.allText.includes(dealSecretNext), false);
      assert.equal(mgrDeals.allText.includes(dealSecretLost), false);
      for (const h of contactHeaders) assert.equal(mgrContacts.headers.includes(h), false, `${pattern.label} manager contacts must omit ${h}`);
      for (const v of Object.values(contactSecrets)) assert.equal(mgrContacts.allText.includes(v), false);
    } else {
      for (const h of dealHeaders) assert.ok(mgrDeals.headers.includes(h), `${pattern.label} manager deals should include ${h}`);
      assert.ok(mgrDeals.allText.includes(dealSecretNext));
      assert.ok(mgrDeals.allText.includes(dealSecretLost));
      for (const h of contactHeaders) assert.ok(mgrContacts.headers.includes(h), `${pattern.label} manager contacts should include ${h}`);
      for (const v of Object.values(contactSecrets)) assert.ok(mgrContacts.allText.includes(v));
    }

    // Admin always retains restricted columns and values.
    const adminDeals = await parseXlsxHeadersAndCells(USER.director, 'deals');
    for (const h of dealHeaders) assert.ok(adminDeals.headers.includes(h), `${pattern.label} admin deals should include ${h}`);
    assert.ok(adminDeals.allText.includes(dealSecretNext));
    assert.ok(adminDeals.allText.includes(dealSecretLost));

    const adminContacts = await parseXlsxHeadersAndCells(USER.director, 'contacts');
    for (const h of contactHeaders) assert.ok(adminContacts.headers.includes(h), `${pattern.label} admin contacts should include ${h}`);
    for (const v of Object.values(contactSecrets)) assert.ok(adminContacts.allText.includes(v));
  }
});

test('overridable field registry guard fails when OVERRIDABLE_FIELDS changes without updating tests', () => {
  const expected: Record<string, string[]> = {
    Deal: ['management_note', 'lost_reason', 'next_step', 'primary_contact_id'],
    Contact: ['email', 'phone', 'mobile', 'title', 'department', 'reports_to_contact_id'],
    Product: ['cost_price'],
  };
  assert.deepEqual(OVERRIDABLE_FIELDS, expected);
});
