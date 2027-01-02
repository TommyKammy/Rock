// QA for Rock layer-1 access control (AccessKit 0.1.0 Developer Preview).
// Dedicated throwaway database; never touches rock_mvp or rock_mvp_test.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER, TENANT } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { HttpError, type Ctx } from '../src/access.ts';
import {
  accessPolicySummary, allowed, assertAllowed, capabilitiesFor, check, policyFor,
  principalOf, projectRow, validatePatch,
  type AccessType,
} from '../src/authz.ts';
import { readableDealEventKinds, readableDealEventKindsForFields } from '../src/usecases.ts';

const DB_NAME = 'rock_mvp_test_accesspolicy';
process.env.ROCK_DB = DB_NAME;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  app = createApp(db);
});
after(async () => {
  await db.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (user) headers['x-rock-user'] = user;
  const r = await app.request('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

// ---------------------------------------------------------------------------
// Direct authz.ts checks (no HTTP, no database dependency beyond hooks)
// ---------------------------------------------------------------------------
type Resource = 'Deal' | 'Account' | 'Contact' | 'Quote' | 'Lead' | 'Task' | 'Product' | 'NoteDocument' | 'Contract' | 'InstalledAsset' | 'Case';
type Role = 'rep' | 'manager' | 'admin';
const ALL_ROLES: Role[] = ['rep', 'manager', 'admin'];
const MANAGERS: Role[] = ['manager', 'admin'];

// Expected policy table (independent transcription of the documented grant table).
const MATRIX: Record<Resource, Record<string, Role[]>> = {
  Deal: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
  Account: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
  Contact: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
  Quote: {
    read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, submit: ALL_ROLES,
    approve: MANAGERS, reject: MANAGERS, withdraw_approval: ALL_ROLES, confirm: ALL_ROLES, cancel: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS,
  },
  Lead: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, convert: ALL_ROLES, archive: ALL_ROLES, import: MANAGERS, export: MANAGERS },
  Task: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, complete: ALL_ROLES, archive: ALL_ROLES },
  Product: { read: ALL_ROLES, create: ['admin'], update: ['admin'], archive: ['admin'] },
  NoteDocument: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES },
  Contract: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, renew: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
  InstalledAsset: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
  Case: { read: ALL_ROLES, create: ALL_ROLES, update: ALL_ROLES, archive: ALL_ROLES, export: MANAGERS },
};

const T1 = TENANT; // seeded demo tenant (valid opaque UUID token)
const T2 = '00000000-0000-4000-8000-999999999999'; // synthetic second tenant, never seeded

const ctxOf = (roles: string[], tenantId: string = T1, userId: string = 'qa-user'): Ctx => ({ tenantId, userId, roles });
const repCtx = (tenantId: string = T1): Ctx => ctxOf(['rep'], tenantId, 'qa-rep');
const managerCtx = (tenantId: string = T1): Ctx => ctxOf(['rep', 'manager'], tenantId, 'qa-manager');
const adminCtx = (tenantId: string = T1): Ctx => ctxOf(['rep', 'manager', 'admin'], tenantId, 'qa-admin');

const DEAL_ID = '00000000-0000-4000-8000-000000000101';
const ACCOUNT_ID = '00000000-0000-4000-8000-000000000201';
const DEAL_READ_FIELDS = [
  'id', 'name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'account_id',
  'primary_contact_id', 'lost_reason', 'management_note',
];
const DEAL_REP_READ_FIELDS = DEAL_READ_FIELDS.filter((f) => f !== 'management_note');
const DEAL_REP_WRITE_FIELDS = ['name', 'stage', 'amount', 'close_date', 'next_step', 'primary_contact_id', 'lost_reason'];
const DEAL_MANAGER_WRITE_FIELDS = ['name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'primary_contact_id', 'lost_reason', 'management_note'];
const DEAL_VALUES = Object.freeze({
  id: DEAL_ID, name: 'テスト商談', stage: 'proposal', amount: 1200000, close_date: '2027-03-31',
  next_step: '見積書を送付', owner_id: '00000000-0000-4000-8000-000000000301',
  account_id: '00000000-0000-4000-8000-000000000401', primary_contact_id: '', lost_reason: '',
  management_note: '上長だけが読むメモ',
});

const hasError = (status: number, code: string) => (e: unknown): boolean =>
  e instanceof HttpError && e.status === status && e.code === code;

test('authz: resource × action × role allow/deny table matches documented grants', () => {
  const contexts: Record<Role, Ctx> = { rep: repCtx(), manager: managerCtx(), admin: adminCtx() };
  for (const [type, actions] of Object.entries(MATRIX) as [Resource, Record<string, Role[]>][]) {
    for (const role of ALL_ROLES) {
      const caps = capabilitiesFor(contexts[role])[type];
      assert.deepEqual(Object.keys(caps).sort(), Object.keys(actions).sort(), role + ' ' + type + ' action list');
      for (const [action, allowedRoles] of Object.entries(actions)) {
        const expected = allowedRoles.includes(role);
        const label = role + ' ' + type + '.' + action;
        assert.equal(caps[action], expected, label + ' capability');
        assert.equal(allowed(contexts[role], type, action), expected, label + ' allowed()');
        const d = check(contexts[role], type, action);
        assert.equal(d.allow, expected, label + ' check()');
        if (expected) {
          assert.ok(Array.isArray(d.fields), label + ' fields array');
          assert.equal(d.reasonCode, undefined, label + ' no reasonCode on allow');
        } else {
          assert.deepEqual(d, { allow: false, fields: [], reasonCode: 'NO_GRANT' }, label + ' deny shape');
        }
      }
    }
  }
});

test('authz: effective roles — default is rep; manager/admin grants are additive', () => {
  const bare: Ctx = { tenantId: T1, userId: 'qa-bare' };
  assert.deepEqual(principalOf(bare), {
    id: 'qa-bare', kind: 'human', tenantId: T1, active: true, membershipActive: true,
    roles: ['rep'], accessEpoch: 'rock-access-v1',
  });
  assert.equal(check(bare, 'Deal', 'read').allow, true);
  assert.equal(check(bare, 'Deal', 'export').allow, false);
  assert.equal(check(bare, 'Product', 'create').allow, false);

  // A manager has rep+manager: manager-only export/approval actions are added.
  assert.equal(check(managerCtx(), 'Deal', 'export').allow, true);
  assert.equal(check(managerCtx(), 'Quote', 'approve').allow, true);
  assert.equal(check(managerCtx(), 'Product', 'create').allow, false);
  // An admin has rep+manager+admin: admin-only Product writes are added too.
  assert.equal(check(adminCtx(), 'Product', 'create').allow, true);
  assert.equal(check(adminCtx(), 'Product', 'update').allow, true);
  assert.equal(check(adminCtx(), 'Product', 'archive').allow, true);
  assert.equal(check(adminCtx(), 'Quote', 'approve').allow, true);
  // Single-role contexts still use that role's own grants (roles are unioned, not hierarchical in AccessKit).
  assert.equal(check(ctxOf(['manager']), 'Deal', 'export').allow, true);
  assert.equal(check(ctxOf(['admin']), 'Product', 'update').allow, true);
});

test('authz: Deal field grants — rep read/write exclude manager-only fields; manager/admin include them', () => {
  const repRead = check(repCtx(), 'Deal', 'read');
  assert.deepEqual(repRead, { allow: true, fields: [...DEAL_REP_READ_FIELDS] });
  assert.equal(repRead.fields.includes('management_note'), false);
  assert.equal(repRead.fields.includes('owner_id'), true);
  assert.deepEqual(check(repCtx(), 'Deal', 'update').fields, DEAL_REP_WRITE_FIELDS);

  for (const roleCtx of [managerCtx(), adminCtx()]) {
    const read = check(roleCtx, 'Deal', 'read');
    assert.deepEqual(read, { allow: true, fields: [...DEAL_READ_FIELDS] });
    assert.equal(read.fields.includes('management_note'), true);
    assert.deepEqual(check(roleCtx, 'Deal', 'update').fields, DEAL_MANAGER_WRITE_FIELDS);
  }

  // Other resources: field differences between roles.
  assert.deepEqual(check(repCtx(), 'Account', 'update').fields, ['name', 'industry', 'website', 'phone', 'address', 'description', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms']);
  assert.deepEqual(check(managerCtx(), 'Account', 'update').fields, ['name', 'industry', 'website', 'phone', 'address', 'description', 'owner_id', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms']);
  assert.deepEqual(check(adminCtx(), 'Account', 'update').fields, check(managerCtx(), 'Account', 'update').fields);
  assert.deepEqual(check(repCtx(), 'Contact', 'update').fields, ['name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'reports_to_contact_id']);
  assert.deepEqual(check(managerCtx(), 'Contact', 'update').fields, ['name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'owner_id', 'reports_to_contact_id']);
  for (const roleCtx of [repCtx(), managerCtx(), adminCtx()]) {
    assert.equal(check(roleCtx, 'Contact', 'read').fields.includes('reports_to_contact_id'), true);
    assert.equal(check(roleCtx, 'Contact', 'update').fields.includes('reports_to_contact_id'), true);
    assert.equal(check(roleCtx, 'Contact', 'create').fields.includes('reports_to_contact_id'), false);
  }
  assert.deepEqual(check(repCtx(), 'Lead', 'update').fields, ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes']);
  assert.deepEqual(check(managerCtx(), 'Lead', 'update').fields, ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_id']);
  assert.deepEqual(check(repCtx(), 'Task', 'update').fields, ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'deal_id', 'account_id', 'contact_id', 'lead_id']);
  assert.deepEqual(check(managerCtx(), 'Task', 'update').fields, ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id']);
  assert.deepEqual(check(adminCtx(), 'Product', 'create').fields, ['code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active']);
  assert.deepEqual(check(repCtx(), 'Product', 'create'), { allow: false, fields: [], reasonCode: 'NO_GRANT' });
  assert.deepEqual(check(managerCtx(), 'Product', 'update'), { allow: false, fields: [], reasonCode: 'NO_GRANT' });
  assert.deepEqual(check(adminCtx(), 'Product', 'update').fields, ['code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active']);
  assert.equal(check(repCtx(), 'Product', 'read').fields.includes('min_unit_price'), true);
  assert.equal(check(managerCtx(), 'Product', 'read').fields.includes('min_unit_price'), true);
  assert.equal(check(adminCtx(), 'Product', 'read').fields.includes('min_unit_price'), true);
  assert.equal(check(repCtx(), 'Product', 'read').fields.includes('cost_price'), false);
  assert.equal(check(managerCtx(), 'Product', 'read').fields.includes('cost_price'), true);
  assert.equal(check(adminCtx(), 'Product', 'read').fields.includes('cost_price'), true);
});

test('authz: unregistered roles, actions and resource types fail closed', () => {
  const ghost = ctxOf(['ghost']);
  for (const [type, actions] of Object.entries(MATRIX) as [Resource, Record<string, Role[]>][]) {
    for (const action of Object.keys(actions)) {
      assert.deepEqual(check(ghost, type, action), { allow: false, fields: [], reasonCode: 'NO_GRANT' }, 'ghost ' + type + '.' + action);
    }
    assert.ok(Object.values(capabilitiesFor(ghost)[type]).every((v) => v === false), 'ghost capabilities ' + type);
  }
  assert.throws(() => assertAllowed(ghost, 'Deal', 'read'), hasError(403, 'NO_GRANT'));

  // Unknown action on a registered resource type is an AccessKit error, never a permit.
  for (const [type, action] of [['Deal', 'delete'], ['Deal', 'manage'], ['Product', 'export'], ['Quote', 'update_stage']] as const) {
    assert.deepEqual(check(repCtx(), type, action), { allow: false, fields: [], reasonCode: 'INVALID_INPUT' }, type + '.' + action);
    assert.equal(allowed(repCtx(), type, action), false);
  }
  assert.throws(() => assertAllowed(repCtx(), 'Deal', 'delete'), hasError(422, 'INVALID_INPUT'));

  // Unknown resource type as well.
  assert.deepEqual(check(repCtx(), 'UnknownResource' as AccessType, 'read'), { allow: false, fields: [], reasonCode: 'INVALID_INPUT' });

  // Adding an unknown role next to a valid role does not add permissions or deny the valid role.
  const mixed = ctxOf(['ghost', 'rep']);
  assert.equal(check(mixed, 'Deal', 'read').allow, true);
  assert.equal(check(mixed, 'Deal', 'export').allow, false);
  assert.equal(check(mixed, 'Product', 'create').allow, false);
});

test('authz: policy metadata, per-tenant compilation and fail-closed on compile error', () => {
  const summary = accessPolicySummary();
  assert.equal(summary.semanticsVersion, 'strict/1');
  assert.equal(summary.catalogId, 'rock-crm-catalog');
  assert.equal(summary.catalogRevision, 1);
  assert.equal(summary.policyId, 'rock-crm-policy');
  assert.equal(summary.policyRevision, 1);
  assert.equal(summary.provider, '@accesskit/provider-casl@0.1.0');
  assert.equal(summary.epoch, 'rock-access-v1');
  assert.deepEqual(summary.roles, ['rep', 'manager', 'admin']);
  assert.deepEqual(summary.resourceTypes, Object.keys(MATRIX));
  assert.match(summary.catalogDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(summary.grantCount, 169);

  const compiledA = policyFor(T1);
  const compiledB = policyFor(T2);
  assert.equal(compiledA.tenantId, T1);
  assert.equal(compiledB.tenantId, T2);
  assert.notEqual(compiledA, compiledB);
  assert.equal(policyFor(T1), compiledA, 'compiled policy is cached per tenant');
  assert.equal(policyFor(T2), compiledB);
  assert.equal(compiledA.providerVersion, '@accesskit/provider-casl@0.1.0+@casl/ability@7.1.3');
  assert.equal(compiledA.policyRef.semanticsVersion, 'strict/1');
  assert.equal(compiledA.catalogRef.digest, summary.catalogDigest);
  assert.equal(compiledB.catalogRef.digest, summary.catalogDigest);
  assert.notEqual(compiledA.policyRef.digest, compiledB.policyRef.digest, 'policy digest includes tenant');

  // An invalid tenant cannot compile an AccessKit policy: policyFor throws, check/assert/project/validate refuse.
  assert.throws(() => policyFor('bad tenant'), /AccessKit policy compilation failed/);
  const bad: Ctx = { tenantId: 'bad tenant', userId: 'qa-bad', roles: ['rep'] };
  assert.deepEqual(check(bad, 'Deal', 'read'), { allow: false, fields: [], reasonCode: 'ACCESSKIT_ERROR' });
  assert.equal(allowed(bad, 'Deal', 'read'), false);
  assert.ok(Object.values(capabilitiesFor(bad).Deal).every((v) => v === false));
  assert.throws(() => assertAllowed(bad, 'Deal', 'read'), hasError(403, 'ACCESSKIT_ERROR'));
  assert.equal(projectRow(bad, 'Deal', { id: DEAL_ID, version: 7, tenant_id: 'bad tenant' }, DEAL_VALUES), null);
  assert.throws(() => validatePatch(bad, 'Deal', { id: DEAL_ID, version: 7, tenant_id: 'bad tenant' }, { name: 'x' }), hasError(403, 'ACCESSKIT_ERROR'));
});

test('authz: tenant mismatch is rejected with TENANT_MISMATCH for check/project/validate', () => {
  const rowA = { id: DEAL_ID, version: 7, tenant_id: T1 };
  const rowB = { id: DEAL_ID, version: 7, tenant_id: T2 };

  assert.deepEqual(check(repCtx(T1), 'Deal', 'read', rowB), { allow: false, fields: [], reasonCode: 'TENANT_MISMATCH' });
  assert.throws(() => assertAllowed(repCtx(T1), 'Deal', 'read', rowB), hasError(403, 'TENANT_MISMATCH'));
  assert.equal(projectRow(repCtx(T1), 'Deal', rowB, DEAL_VALUES), null);
  assert.throws(() => validatePatch(repCtx(T1), 'Deal', rowB, { name: '別テナント更新' }), hasError(403, 'TENANT_MISMATCH'));

  // Cross-tenant the other direction, and a second tenant's own compiled policy still works for its own rows.
  assert.deepEqual(check(repCtx(T2), 'Deal', 'read', rowA), { allow: false, fields: [], reasonCode: 'TENANT_MISMATCH' });
  assert.equal(projectRow(repCtx(T2), 'Deal', rowA, DEAL_VALUES), null);
  assert.throws(() => validatePatch(repCtx(T2), 'Deal', rowA, { name: 'x' }), hasError(403, 'TENANT_MISMATCH'));
  assert.equal(check(repCtx(T1), 'Deal', 'read', rowA).allow, true);
  assert.equal(projectRow(repCtx(T2), 'Deal', rowB, DEAL_VALUES)?.id, DEAL_ID);
  assert.deepEqual(validatePatch(repCtx(T2), 'Deal', rowB, { name: 'テナントBの商談' }), { name: 'テナントBの商談' });

  // Rows without tenant_id fall back to the request context (used by action-only checks).
  assert.equal(check(repCtx(T1), 'Deal', 'read', { id: DEAL_ID, version: 7 }).allow, true);
});

test('authz: validatePatch allows granted fields and rejects forbidden/unknown/mistyped/empty patches', () => {
  const dealRow = { id: DEAL_ID, version: 7, tenant_id: T1 };
  const repOk = validatePatch(repCtx(), 'Deal', dealRow, { name: '新名称', stage: 'proposal', amount: 1200000, next_step: '次回連絡' });
  assert.deepEqual(repOk, { name: '新名称', stage: 'proposal', amount: 1200000, next_step: '次回連絡' });
  assert.deepEqual(Object.keys(repOk), ['name', 'stage', 'amount', 'next_step'], 'changes in action field order');

  // Forbidden fields for rep: manager-only management_note/owner_id and read-only account_id/id.
  for (const field of ['management_note', 'owner_id', 'account_id', 'id']) {
    const value = field === 'owner_id' || field === 'account_id' || field === 'id' ? '00000000-0000-4000-8000-000000000301' : 'x';
    assert.throws(
      () => validatePatch(repCtx(), 'Deal', dealRow, { [field]: value }),
      hasError(422, 'FIELD_NOT_ALLOWED'),
      'rep must not write ' + field,
    );
  }
  // Unknown key: rejected before field permission/type checks.
  assert.throws(() => validatePatch(repCtx(), 'Deal', dealRow, { not_a_deal_field: 'x' }), hasError(422, 'UNKNOWN_FIELD'));
  assert.throws(() => validatePatch(managerCtx(), 'Deal', dealRow, { not_a_deal_field: 'x', name: 'ok' }), hasError(422, 'UNKNOWN_FIELD'));
  // Wrong scalar types for allowed fields: entire patch rejected, never coerced.
  assert.throws(() => validatePatch(repCtx(), 'Deal', dealRow, { amount: '1200000' }), hasError(422, 'INVALID_VALUE'));
  assert.throws(() => validatePatch(repCtx(), 'Deal', dealRow, { amount: 1.5 }), hasError(422, 'INVALID_VALUE'));
  assert.throws(() => validatePatch(repCtx(), 'Deal', dealRow, { name: 42 }), hasError(422, 'INVALID_VALUE'));
  assert.throws(() => validatePatch(repCtx(), 'Deal', dealRow, { stage: true }), hasError(422, 'INVALID_VALUE'));
  // One forbidden key among valid keys rejects the whole patch.
  assert.throws(
    () => validatePatch(repCtx(), 'Deal', dealRow, { name: '変更', stage: 'discovery', management_note: '混入' }),
    hasError(422, 'FIELD_NOT_ALLOWED'),
  );
  // Empty patch is rejected (422 INVALID_INPUT), for every role.
  for (const c of [repCtx(), managerCtx(), adminCtx()]) {
    assert.throws(() => validatePatch(c, 'Deal', dealRow, {}), hasError(422, 'INVALID_INPUT'), 'empty Deal patch');
    assert.throws(() => validatePatch(c, 'Account', { id: ACCOUNT_ID, version: 3, tenant_id: T1 }, {}), hasError(422, 'INVALID_INPUT'), 'empty Account patch');
  }

  // Manager and admin may write management_note and owner_id.
  assert.deepEqual(
    validatePatch(managerCtx(), 'Deal', dealRow, { management_note: '上長メモ', owner_id: '00000000-0000-4000-8000-000000000301', amount: 1500000 }),
    { amount: 1500000, owner_id: '00000000-0000-4000-8000-000000000301', management_note: '上長メモ' },
  );
  assert.deepEqual(
    validatePatch(adminCtx(), 'Deal', dealRow, { management_note: '管理者メモ', owner_id: '00000000-0000-4000-8000-000000000301' }),
    { owner_id: '00000000-0000-4000-8000-000000000301', management_note: '管理者メモ' },
  );

  // Account: rep cannot set owner_id; manager/admin can; ordinary fields are allowed for rep.
  const accountRow = { id: ACCOUNT_ID, version: 3, tenant_id: T1 };
  assert.throws(() => validatePatch(repCtx(), 'Account', accountRow, { owner_id: '00000000-0000-4000-8000-000000000301' }), hasError(422, 'FIELD_NOT_ALLOWED'));
  assert.deepEqual(validatePatch(repCtx(), 'Account', accountRow, { name: '取引先名', website: 'https://example.test' }), { name: '取引先名', website: 'https://example.test' });
  assert.deepEqual(validatePatch(managerCtx(), 'Account', accountRow, { owner_id: '00000000-0000-4000-8000-000000000301' }), { owner_id: '00000000-0000-4000-8000-000000000301' });
  assert.deepEqual(validatePatch(adminCtx(), 'Account', accountRow, { owner_id: '00000000-0000-4000-8000-000000000301' }), { owner_id: '00000000-0000-4000-8000-000000000301' });

  // Documented boundary: AccessKit validateWrite checks catalog scalar type + field grant only.
  // Enum/range domain checks belong to validation.ts in the usecase (e.g. stage, amount <= 1e12).
  assert.deepEqual(validatePatch(repCtx(), 'Deal', dealRow, { stage: 'not-a-real-stage' }), { stage: 'not-a-real-stage' });
  assert.deepEqual(validatePatch(repCtx(), 'Deal', dealRow, { amount: 1e13 }), { amount: 1e13 });
});

test('authz: projectRow keeps only granted fields and never leaks ungranted values', () => {
  const dealRow = { id: DEAL_ID, version: 7, tenant_id: T1 };
  const repDto = projectRow(repCtx(), 'Deal', dealRow, DEAL_VALUES);
  assert.ok(repDto, 'rep projection must succeed');
  assert.equal(Object.hasOwn(repDto, 'management_note'), false, 'rep DTO has no management_note key');
  assert.deepEqual(Object.keys(repDto), DEAL_REP_READ_FIELDS);
  assert.deepEqual(repDto, {
    id: DEAL_ID, name: 'テスト商談', stage: 'proposal', amount: 1200000, close_date: '2027-03-31',
    next_step: '見積書を送付', owner_id: '00000000-0000-4000-8000-000000000301',
    account_id: '00000000-0000-4000-8000-000000000401', primary_contact_id: '', lost_reason: '',
  });

  for (const c of [managerCtx(), adminCtx()]) {
    const dto = projectRow(c, 'Deal', dealRow, DEAL_VALUES);
    assert.ok(dto);
    assert.deepEqual(Object.keys(dto), DEAL_READ_FIELDS);
    assert.equal(dto.management_note, '上長だけが読むメモ');
  }

  // Unregistered role: no projection.
  assert.equal(projectRow(ctxOf(['ghost']), 'Deal', dealRow, DEAL_VALUES), null);
  // Source values must contain catalog fields only (extra key => INVALID_SOURCE => null).
  assert.equal(projectRow(repCtx(), 'Deal', dealRow, { ...DEAL_VALUES, unexpected_column: 'x' }), null);
  // Wrong source tenant (row tenant) is rejected by AccessKit TENANT_MISMATCH.
  assert.equal(projectRow(repCtx(T1), 'Deal', { ...dealRow, tenant_id: T2 }, DEAL_VALUES), null);

  // Account projection: all Account fields are readable by rep; projection still returns only catalog fields.
  const accountValues = {
    id: ACCOUNT_ID, name: 'テスト取引先', industry: '卸売', website: 'https://example.test', phone: '03-0000-0000',
    address: '東京都千代田区', description: '合成データ', owner_id: '00000000-0000-4000-8000-000000000301',
  };
  const accountDto = projectRow(repCtx(), 'Account', { id: ACCOUNT_ID, version: 3, tenant_id: T1 }, accountValues);
  assert.deepEqual(accountDto, accountValues);
});

// ---------------------------------------------------------------------------
// API-level checks through the existing createApp(db)
// ---------------------------------------------------------------------------
test('API: /me capabilities reflect effective roles rep, rep+manager, rep+manager+admin', async () => {
  const checkMe = async (user: string, role: Role) => {
    const r = await call(user, 'GET', '/me');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.capabilities);
    for (const [type, actions] of Object.entries(MATRIX) as [Resource, Record<string, Role[]>][]) {
      assert.deepEqual(Object.keys(r.body.capabilities[type]).sort(), Object.keys(actions).sort(), role + ' ' + type + ' actions');
      for (const [action, allowedRoles] of Object.entries(actions)) {
        assert.equal(r.body.capabilities[type][action], allowedRoles.includes(role), role + ' ' + type + '.' + action);
      }
    }
    return r.body;
  };
  const repMe = await checkMe(USER.aoki, 'rep');
  assert.equal(repMe.capabilities.Deal.read, true);
  assert.equal(repMe.capabilities.Deal.update, true);
  assert.equal(repMe.capabilities.Deal.export, false);
  assert.equal(repMe.capabilities.Account.export, false);
  assert.equal(repMe.capabilities.Quote.approve, false);
  assert.equal(repMe.capabilities.Lead.import, false);
  assert.equal(repMe.capabilities.Product.create, false);
  assert.equal(repMe.isAdmin, false);

  const mgrMe = await checkMe(USER.east, 'manager');
  assert.equal(mgrMe.capabilities.Deal.export, true);
  assert.equal(mgrMe.capabilities.Quote.approve, true);
  assert.equal(mgrMe.capabilities.Lead.import, true);
  assert.equal(mgrMe.capabilities.Product.create, false);
  assert.equal(mgrMe.isAdmin, false);

  const admMe = await checkMe(USER.director, 'admin');
  assert.equal(admMe.capabilities.Product.create, true);
  assert.equal(admMe.capabilities.Product.update, true);
  assert.equal(admMe.capabilities.Product.archive, true);
  assert.equal(admMe.capabilities.Quote.approve, true);
  assert.equal(admMe.capabilities.Deal.export, true);
  assert.equal(admMe.isAdmin, true);

  assert.equal((await call(null, 'GET', '/me')).status, 401);
});

test('API: deal read projection and history filter hide management_note from rep; manager sees it', async () => {
  const repList = await call(USER.aoki, 'GET', '/deals');
  assert.equal(repList.status, 200);
  assert.ok(repList.body.length > 0);
  assert.ok(repList.body.every((d: any) => !Object.hasOwn(d, 'management_note')), 'rep list omits management_note');
  const target = repList.body.find((d: any) => d.stage === 'contact');
  assert.ok(target, 'seeded contact-stage deal for aoki');

  const repBefore = await call(USER.aoki, 'GET', '/deals/' + target.id);
  assert.equal(repBefore.status, 200);
  assert.equal(Object.hasOwn(repBefore.body, 'management_note'), false);

  const mgrBefore = await call(USER.east, 'GET', '/deals/' + target.id);
  assert.equal(mgrBefore.status, 200, 'manager can see subordinate deal');
  assert.equal(mgrBefore.body.management_note, '');

  const noteText = '上長メモ（合成）: 決裁者は来月異動';
  const mgrSet = await call(USER.east, 'PATCH', '/deals/' + target.id, { version: mgrBefore.body.version, managementNote: noteText });
  assert.equal(mgrSet.status, 200, JSON.stringify(mgrSet.body));
  assert.equal(mgrSet.body.management_note, noteText);
  assert.equal(mgrSet.body.version, mgrBefore.body.version + 1);
  assert.equal(mgrSet.body.events[0].kind, 'management_note');
  assert.equal(mgrSet.body.events[0].new_value, noteText);

  const repAfter = await call(USER.aoki, 'GET', '/deals/' + target.id);
  assert.equal(repAfter.status, 200);
  assert.equal(Object.hasOwn(repAfter.body, 'management_note'), false, 'rep detail omits management_note');
  assert.equal(repAfter.body.events.some((e: any) => e.kind === 'management_note'), false, 'rep history filter drops management_note events');
  assert.equal(repAfter.body.version, mgrSet.body.version);

  const admAfter = await call(USER.director, 'GET', '/deals/' + target.id);
  assert.equal(admAfter.status, 200);
  assert.equal(admAfter.body.management_note, noteText, 'admin (rep+manager+admin) sees management_note');
  assert.ok(admAfter.body.events.some((e: any) => e.kind === 'management_note' && e.new_value === noteText));
});

test('API: deal write denials — management_note/owner_id/creation are refused and audited in a separate transaction', async () => {
  const list = await call(USER.aoki, 'GET', '/deals');
  const target = list.body.find((d: any) => d.stage === 'contact');
  assert.ok(target);
  const current = await call(USER.aoki, 'GET', '/deals/' + target.id);
  const version = current.body.version;
  const ownerId = current.body.owner_id;
  assert.equal(ownerId, USER.aoki);

  const countsBefore = (await db.read((q) => q(
    "select (select count(*)::int from rock.audit_event where outcome = 'success') as success_audit, (select count(*)::int from rock.outbox_event) as outbox",
  ))).rows[0];

  const deniedNote = await call(USER.aoki, 'PATCH', '/deals/' + target.id, { version, managementNote: '担当者による不正な上長メモ' });
  assert.equal(deniedNote.status, 422);
  assert.equal(deniedNote.body.error, 'この項目を変更する権限がありません。');
  const deniedOwner = await call(USER.aoki, 'PATCH', '/deals/' + target.id, { version, ownerId: USER.aoki });
  assert.equal(deniedOwner.status, 422);
  assert.equal(deniedOwner.body.error, 'この項目を変更する権限がありません。');

  // Business row is unchanged and no success audit/outbox was appended by the refused writes.
  const row = (await db.read((q) => q('select management_note, version, owner_id from rock.deal where id = $1', [target.id]))).rows[0];
  assert.equal(row.version, version);
  assert.equal(row.owner_id, ownerId);
  assert.notEqual(row.management_note, '担当者による不正な上長メモ');
  const countsAfter = (await db.read((q) => q(
    "select (select count(*)::int from rock.audit_event where outcome = 'success') as success_audit, (select count(*)::int from rock.outbox_event) as outbox",
  ))).rows[0];
  assert.equal(countsAfter.success_audit, countsBefore.success_audit);
  assert.equal(countsAfter.outbox, countsBefore.outbox);

  // Each refusal is recorded in audit_event by a separate db.write transaction after rollback.
  const denied = (await db.read((q) => q(
    "select action, outcome, detail, object_id from rock.audit_event where outcome = 'denied' and action = 'deal.update' and object_id = $1 order by id asc",
    [target.id],
  ))).rows;
  assert.equal(denied.length, 2);
  for (const a of denied) assert.equal(a.detail?.reason, 'FIELD_NOT_ALLOWED');
  // The refusal audit must not contain the attempted field value.
  assert.equal(JSON.stringify(denied).includes('担当者による不正な上長メモ'), false);

  // POST /deals: rep cannot create a deal with managementNote (or ownerId).
  const dealsBefore = (await db.read((q) => q('select count(*)::int as n from rock.deal'))).rows[0].n;
  const deniedCreate = await call(USER.aoki, 'POST', '/deals', {
    name: '拒否されるべき商談', accountId: target.account_id, amount: 100000, closeDate: '2027-03-31', managementNote: 'x',
  });
  assert.equal(deniedCreate.status, 422);
  assert.equal(deniedCreate.body.error, 'この項目を指定する権限がありません。');
  const dealsAfter = (await db.read((q) => q('select count(*)::int as n from rock.deal'))).rows[0].n;
  assert.equal(dealsAfter, dealsBefore);
  const createDenied = (await db.read((q) => q(
    "select action, outcome, detail from rock.audit_event where outcome = 'denied' and action = 'deal.create' order by id desc limit 1",
  ))).rows[0];
  assert.ok(createDenied);
  assert.equal(createDenied.detail?.reason, 'FIELD_NOT_ALLOWED');
});

test('API: account denials — rep cannot set ownerId on create/patch; manager can transfer within visible team', async () => {
  // Rep can create an account with allowed fields (owner defaults to the caller).
  const created = await call(USER.aoki, 'POST', '/accounts', { name: 'アクセス制御テスト商会', industry: '卸売', website: 'https://example.test/access', description: '合成データ' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.owner_id, USER.aoki);
  assert.equal(created.body.version, 1);
  const accountId = created.body.id;

  // Create with ownerId is refused at layer 1 for rep.
  const deniedCreate = await call(USER.aoki, 'POST', '/accounts', { name: '拒否される商会', industry: '卸売', ownerId: USER.fujino });
  assert.equal(deniedCreate.status, 422);
  assert.equal(deniedCreate.body.error, 'この項目を指定する権限がありません。');
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.account where name = $1', ['拒否される商会']))).rows[0].n, 0);
  const createAudit = (await db.read((q) => q(
    "select action, outcome, detail from rock.audit_event where outcome = 'denied' and action = 'account.create' order by id desc limit 1",
  ))).rows[0];
  assert.ok(createAudit);
  assert.equal(createAudit.detail?.reason, 'FIELD_NOT_ALLOWED');

  // Rep owns the account (layer 2 edit passes), but owner_id is not a granted writable field for rep.
  const deniedPatch = await call(USER.aoki, 'PATCH', '/accounts/' + accountId, { version: 1, ownerId: USER.fujino });
  assert.equal(deniedPatch.status, 422);
  assert.equal(deniedPatch.body.error, 'この項目を変更する権限がありません。');
  const unchanged = (await db.read((q) => q('select owner_id, version, name from rock.account where id = $1', [accountId]))).rows[0];
  assert.equal(unchanged.owner_id, USER.aoki);
  assert.equal(unchanged.version, 1);
  assert.equal(unchanged.name, 'アクセス制御テスト商会');
  const patchAudit = (await db.read((q) => q(
    "select action, outcome, detail, object_id from rock.audit_event where outcome = 'denied' and action = 'account.update' and object_id = $1 order by id desc limit 1",
    [accountId],
  ))).rows[0];
  assert.ok(patchAudit);
  assert.equal(patchAudit.detail?.reason, 'FIELD_NOT_ALLOWED');

  // Another rep is refused by layer 2 (not owner/manager) even for an ordinary field.
  const otherRep = await call(USER.fujino, 'PATCH', '/accounts/' + accountId, { version: 1, name: '他人による変更' });
  assert.equal(otherRep.status, 403);

  // Manager (rep+manager) can edit a subordinate's account and change ownerId to an assignable team member.
  const mgrEdit = await call(USER.east, 'PATCH', '/accounts/' + accountId, { version: 1, name: 'アクセス制御テスト商会（更新）', ownerId: USER.manabe });
  assert.equal(mgrEdit.status, 200, JSON.stringify(mgrEdit.body));
  assert.equal(mgrEdit.body.owner_id, USER.manabe);
  assert.equal(mgrEdit.body.name, 'アクセス制御テスト商会（更新）');
  assert.equal(mgrEdit.body.version, 2);
});

test('API: deal history filters hidden kinds in SQL before LIMIT 200 across GET, PATCH, and POST notes (#3)', async () => {
  const accounts = await call(USER.aoki, 'GET', '/accounts');
  assert.equal(accounts.status, 200);
  const created = await call(USER.aoki, 'POST', '/deals', {
    name: '履歴制限テスト商談A', accountId: accounts.body[0].id, amount: 500000, closeDate: '2027-06-30',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dealId = created.body.id;

  // Insert 205 visible note events (older) and 205 hidden management_note events (newer).
  await db.write(async (q) => {
    await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, created_at)
       select $1, $2, $3, 'note', 'visible-' || lpad(g::text, 3, '0'), now() - interval '2 days' + (g * interval '1 second')
       from generate_series(1, 205) as g`,
      [TENANT, dealId, USER.aoki],
    );
    await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at)
       select $1, $2, $3, 'management_note', '', '', 'hidden-secret-' || lpad(g::text, 3, '0'), now() - interval '1 hour' + (g * interval '1 second')
       from generate_series(1, 205) as g`,
      [TENANT, dealId, USER.east],
    );
  });

  // GET /deals/:id as rep: returns exactly 200 newest visible events (created at now() + 199 newest notes), zero management_note.
  const repGet = await call(USER.aoki, 'GET', '/deals/' + dealId);
  assert.equal(repGet.status, 200);
  assert.equal(repGet.body.events.length, 200);
  assert.ok(repGet.body.events.every((e: any) => e.kind === 'created' || e.kind === 'note'), 'only visible event kinds returned');
  assert.equal(repGet.body.events[0].kind, 'created');
  assert.equal(repGet.body.events[1].body, 'visible-205');
  assert.equal(repGet.body.events[199].body, 'visible-007');
  assert.equal(JSON.stringify(repGet.body).includes('hidden-secret-'), false);

  // PATCH /deals/:id as rep: response uses readDeal() and also returns 200 visible events with new next_step at index 0.
  const repPatch = await call(USER.aoki, 'PATCH', '/deals/' + dealId, { version: repGet.body.version, nextStep: '提案書送付' });
  assert.equal(repPatch.status, 200, JSON.stringify(repPatch.body));
  assert.equal(repPatch.body.events.length, 200);
  assert.equal(repPatch.body.events[0].kind, 'next_step');
  assert.equal(repPatch.body.events[1].kind, 'created');
  assert.equal(repPatch.body.events[2].body, 'visible-205');
  assert.ok(repPatch.body.events.every((e: any) => e.kind !== 'management_note'));
  assert.equal(JSON.stringify(repPatch.body).includes('hidden-secret-'), false);

  // POST /deals/:id/notes as rep: response also returns 200 visible events with new note at index 0.
  const repNote = await call(USER.aoki, 'POST', '/deals/' + dealId + '/notes', { kind: 'note', body: '追加メモ' });
  assert.equal(repNote.status, 201, JSON.stringify(repNote.body));
  assert.equal(repNote.body.events.length, 200);
  assert.equal(repNote.body.events[0].kind, 'note');
  assert.equal(repNote.body.events[0].body, '追加メモ');
  assert.equal(repNote.body.events[1].kind, 'next_step');
  assert.ok(repNote.body.events.every((e: any) => e.kind !== 'management_note'));
  assert.equal(JSON.stringify(repNote.body).includes('hidden-secret-'), false);

  // Manager and admin still see 200 events including management_note.
  for (const viewer of [USER.east, USER.director]) {
    const res = await call(viewer, 'GET', '/deals/' + dealId);
    assert.equal(res.status, 200);
    assert.equal(res.body.events.length, 200);
    assert.ok(res.body.events.some((e: any) => e.kind === 'management_note' && e.new_value === 'hidden-secret-205'));
  }
});

test('API: hidden deal events do not leak content or count in detail, reports, review, or timeline (#3)', async () => {
  const accounts = await call(USER.aoki, 'GET', '/accounts');
  const accountId = accounts.body[0].id;
  const dealA = (await call(USER.aoki, 'POST', '/deals', {
    name: '比較用商談（非表示あり）', accountId, amount: 300000, closeDate: '2027-07-31',
  })).body;
  const dealB = (await call(USER.aoki, 'POST', '/deals', {
    name: '比較用商談（非表示なし）', accountId, amount: 300000, closeDate: '2027-07-31',
  })).body;

  // Give both deals the exact same 3 visible note events; add 210 newer management_note events only to dealA.
  await db.write(async (q) => {
    for (const dealId of [dealA.id, dealB.id]) {
      await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, created_at)
         select $1, $2, $3, 'note', 'common-note-' || g::text, now() - interval '3 hours' + (g * interval '1 second')
         from generate_series(1, 3) as g`,
        [TENANT, dealId, USER.aoki],
      );
    }
    await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at)
       select $1, $2, $3, 'management_note', '', '', 'secret-only-' || g::text, now() - interval '10 minutes' + (g * interval '1 second')
       from generate_series(1, 210) as g`,
      [TENANT, dealA.id, USER.east],
    );
  });

  const repA = await call(USER.aoki, 'GET', '/deals/' + dealA.id);
  const repB = await call(USER.aoki, 'GET', '/deals/' + dealB.id);
  assert.equal(repA.status, 200);
  assert.equal(repB.status, 200);
  const simplify = (events: any[]) => events.map((e) => ({ kind: e.kind, body: e.body, old_value: e.old_value, new_value: e.new_value }));
  assert.equal(repA.body.events.length, 4);
  assert.equal(repB.body.events.length, 4);
  assert.deepEqual(simplify(repA.body.events), simplify(repB.body.events));
  assert.equal(repA.body.events.filter((e: any) => e.kind === 'note').length, 3);
  assert.equal(Object.keys(repA.body).sort().join(','), Object.keys(repB.body).sort().join(','));
  assert.equal(JSON.stringify(repA.body).includes('secret-only-'), false);

  // Reports and review must also exclude management_note from counts and entries for rep.
  const reportsRep = await call(USER.aoki, 'GET', '/reports');
  assert.equal(reportsRep.status, 200);
  assert.equal(reportsRep.body.activity.some((a: any) => a.kind === 'management_note'), false);

  const reviewRep = await call(USER.aoki, 'GET', '/review');
  assert.equal(reviewRep.status, 200);
  const reviewDealA = reviewRep.body.items.find((d: any) => d.id === dealA.id);
  const reviewDealB = reviewRep.body.items.find((d: any) => d.id === dealB.id);
  assert.ok(reviewDealA && reviewDealB);
  assert.equal(reviewDealA.changes.some((ch: any) => ch.kind === 'management_note'), false);
  assert.equal(reviewDealA.changes.length, 4);
  assert.equal(reviewDealB.changes.length, 4);
  assert.equal(reviewDealA.changes.filter((ch: any) => ch.kind === 'note').length, 3);
  assert.deepEqual(simplify(reviewDealA.changes), simplify(reviewDealB.changes));

  // Timeline endpoint must return the exact same visible entries and nextCursor=null without management_note crowding out the page.
  const timelineRepA = await call(USER.aoki, 'GET', '/deals/' + dealA.id + '/timeline?limit=10');
  const timelineRepB = await call(USER.aoki, 'GET', '/deals/' + dealB.id + '/timeline?limit=10');
  assert.equal(timelineRepA.status, 200);
  assert.equal(timelineRepB.status, 200);
  assert.equal(timelineRepA.body.entries.length, 4);
  assert.equal(timelineRepB.body.entries.length, 4);
  assert.equal(timelineRepA.body.nextCursor, null);
  assert.equal(timelineRepB.body.nextCursor, null);
  const simplifyEntry = (entries: any[]) => entries.map((en) => ({ eventType: en.eventType, summary: en.summary, content: en.content }));
  assert.deepEqual(simplifyEntry(timelineRepA.body.entries), simplifyEntry(timelineRepB.body.entries));
  assert.deepEqual(
    timelineRepA.body.entries.filter((en: any) => en.eventType === 'comment.created').map((en: any) => en.content?.body?.text),
    ['common-note-3', 'common-note-2', 'common-note-1'],
  );
  assert.equal(JSON.stringify(timelineRepA.body).includes('secret-only-'), false);
  assert.equal(timelineRepA.body.entries.some((en: any) => String(en.title ?? '').includes('上長メモ') || String(en.summary ?? '').includes('上長メモ')), false);

  // Overview moves must exclude management_note.
  const overviewRep = await call(USER.aoki, 'GET', '/overview');
  assert.equal(overviewRep.status, 200);
  assert.equal(overviewRep.body.moves.some((m: any) => m.kind === 'management_note'), false);

  // Exact visible-event boundary checks with 205 newer management_note events: 0, 199, 200, 201 visible rows.
  for (const visibleCount of [0, 199, 200, 201]) {
    const d = (await call(USER.aoki, 'POST', '/deals', {
      name: `境界テスト商談-${visibleCount}`, accountId, amount: 100000, closeDate: '2027-08-31',
    })).body;
    await db.write(async (q) => {
      await q('delete from rock.deal_event where tenant_id = $1 and deal_id = $2', [TENANT, d.id]);
      if (visibleCount > 0) {
        await q(
          `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, created_at)
           select $1, $2, $3, 'note', 'b-' || g::text, now() - interval '2 days' + (g * interval '1 second')
           from generate_series(1, $4::int) as g`,
          [TENANT, d.id, USER.aoki, visibleCount],
        );
      }
      await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at)
         select $1, $2, $3, 'management_note', '', '', 'boundary-secret-' || g::text, now() - interval '10 minutes' + (g * interval '1 second')
         from generate_series(1, 205) as g`,
        [TENANT, d.id, USER.east],
      );
    });
    const res = await call(USER.aoki, 'GET', '/deals/' + d.id);
    assert.equal(res.status, 200);
    assert.equal(res.body.events.length, Math.min(visibleCount, 200), `visibleCount=${visibleCount}`);
    assert.ok(res.body.events.every((e: any) => e.kind === 'note'));
    assert.equal(JSON.stringify(res.body).includes('boundary-secret-'), false);
  }
});

test('unit: readableDealEventKindsForFields and readableDealEventKinds filter by field permissions (#3)', () => {
  const emptyFieldKinds = readableDealEventKindsForFields([]);
  assert.equal(emptyFieldKinds.includes('management_note'), false);
  assert.equal(emptyFieldKinds.includes('stage'), false);
  assert.equal(emptyFieldKinds.includes('amount'), false);
  assert.equal(emptyFieldKinds.includes('close_date'), false);
  assert.equal(emptyFieldKinds.includes('note'), true);
  assert.equal(emptyFieldKinds.includes('created'), true);

  const partialKinds = readableDealEventKindsForFields(['stage', 'amount']);
  assert.equal(partialKinds.includes('stage'), true);
  assert.equal(partialKinds.includes('amount'), true);
  assert.equal(partialKinds.includes('close_date'), false);
  assert.equal(partialKinds.includes('management_note'), false);

  const managerKinds = readableDealEventKindsForFields(['stage', 'amount', 'close_date', 'next_step', 'owner_id', 'primary_contact_id', 'lost_reason', 'management_note', 'name']);
  assert.equal(managerKinds.includes('management_note'), true);

  // Unregistered role fails closed to empty array.
  assert.deepEqual(readableDealEventKinds(ctxOf(['unknown_role'])), []);
  // Rep excludes management_note; manager includes it.
  assert.equal(readableDealEventKinds(repCtx()).includes('management_note'), false);
  assert.equal(readableDealEventKinds(managerCtx()).includes('management_note'), true);
});

test('API: /search respects readable fields for all 4 resources and never matches hidden management_note (#3)', async () => {
  const marker = 'SRCHPERM741';
  const secretToken = 'MGMT_ONLY_SEARCH_TOKEN_987654';
  const acc = await call(USER.aoki, 'POST', '/accounts', {
    name: `検索権限取引先-${marker}`, industry: '卸売', website: 'https://example.test/srch', description: '合成データ',
  });
  assert.equal(acc.status, 201);
  const accountId = acc.body.id;
  await db.write(async (q) => {
    await q(
      'insert into rock.contact (tenant_id, account_id, owner_id, name, email) values ($1, $2, $3, $4, $5)',
      [TENANT, accountId, USER.aoki, `検索権限担当-${marker}`, `${marker.toLowerCase()}@example.test`],
    );
    await q(
      'insert into rock.lead (tenant_id, owner_id, company_name, contact_name, email, source, status) values ($1, $2, $3, $4, $5, \'web\', \'new\')',
      [TENANT, USER.aoki, `検索権限リード-${marker}`, '担当太郎', `lead-${marker.toLowerCase()}@example.test`],
    );
  });
  const created = await call(USER.aoki, 'POST', '/deals', {
    name: `検索権限商談-${marker}`, accountId, amount: 250000, closeDate: '2027-09-30',
  });
  assert.equal(created.status, 201);
  const mgrSet = await call(USER.east, 'PATCH', '/deals/' + created.body.id, {
    version: created.body.version, managementNote: secretToken,
  });
  assert.equal(mgrSet.status, 200);

  const secretSearch = await call(USER.aoki, 'GET', '/search?q=' + encodeURIComponent(secretToken));
  assert.equal(secretSearch.status, 200);
  assert.equal(secretSearch.body.deals.length, 0);
  assert.equal(JSON.stringify(secretSearch.body).includes(secretToken), false);

  const visibleSearch = await call(USER.aoki, 'GET', '/search?q=' + encodeURIComponent(marker));
  assert.equal(visibleSearch.status, 200);
  assert.deepEqual(Object.keys(visibleSearch.body).sort(), ['accounts', 'contacts', 'deals', 'leads']);
  for (const bucket of ['deals', 'accounts', 'contacts', 'leads']) {
    assert.equal(visibleSearch.body[bucket].length, 1, `expected 1 hit in ${bucket}`);
    assert.deepEqual(Object.keys(visibleSearch.body[bucket][0]).sort(), ['id', 'subtitle', 'title', 'type']);
  }
  assert.equal(JSON.stringify(visibleSearch.body).includes(secretToken), false);
});
