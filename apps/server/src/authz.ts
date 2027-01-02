// Layer 1 authorization: which actions and fields a role may use, decided by AccessKit 0.1.0 (MIT, vendored).
// Layer 2 (which rows exist for this caller) stays in the SQL predicates of access.ts and each usecase.
// AccessKit is a Developer Preview; all coupling to its API is confined to this file.
import { createHash } from 'node:crypto';
import { Type, type TSchema } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit/contract';
import {
  authorize, compilePolicy,
  type AuthorizationDecision, type CatalogDefinition, type CompiledPolicy, type Grant,
  type PolicyDefinition, type PrincipalSnapshot, type ResourceSnapshot,
} from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { projectRead, validateWrite, type WriteTarget } from '@accesskit/protector-json';
import { HttpError, type Ctx } from './access.ts';

export type AccessType = 'Deal' | 'Account' | 'Contact' | 'Quote' | 'Lead' | 'Task' | 'Product' | 'NoteDocument' | 'Contract' | 'InstalledAsset' | 'Case';
export type Role = 'rep' | 'manager' | 'admin';
export type OverridableRole = 'rep' | 'manager';
export const OVERRIDABLE_ROLES: readonly OverridableRole[] = ['rep', 'manager'];
export const LOCKED_SENSITIVE_FIELDS: Partial<Record<AccessType, readonly string[]>> = {
  Deal: ['management_note'],
  Product: ['cost_price'],
};
// Strictly fields whose read projection and/or write checks are enforced end-to-end by existing routes.
export const OVERRIDABLE_FIELDS: Partial<Record<AccessType, readonly string[]>> = {
  Deal: ['management_note', 'lost_reason', 'next_step', 'primary_contact_id'],
  Contact: ['email', 'phone', 'mobile', 'title', 'department', 'reports_to_contact_id'],
  Product: ['cost_price'],
};
export type RoleOverride = {
  denyActions?: Partial<Record<AccessType, string[]>>;
  denyFields?: Partial<Record<AccessType, string[]>>;
};
export type PolicyOverrides = Partial<Record<OverridableRole, RoleOverride>>;
export type TenantPolicySnapshot = {
  policyRevision: number;
  accessEpoch: string;
  overrides: PolicyOverrides;
};
const ROLES: Role[] = ['rep', 'manager', 'admin'];
const SEMANTICS = 'strict/1' as const;
const EPOCH = 'rock-access-v1';

type FieldSpec = { t: 'string' | 'integer' | 'boolean' | 'enum'; values?: readonly string[]; writable?: boolean; nullable?: boolean };

function makeContract(name: AccessType, specs: Record<string, FieldSpec>) {
  const props: Record<string, TSchema> = {};
  for (const [key, spec] of Object.entries(specs)) {
    const scalar = spec.t === 'string' ? Type.String()
      : spec.t === 'integer' ? Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 })
      : spec.t === 'boolean' ? Type.Boolean()
      : Type.Union((spec.values ?? []).map((v) => Type.Literal(v)));
    const base = spec.nullable ? Type.Union([scalar, Type.Null()]) : scalar;
    props[key] = akField(base, { sensitivity: 'INTERNAL', writable: spec.writable === true });
  }
  return defineResourceContract({
    name, version: `${name.toLowerCase()}/1`, tenantColumn: 'tenant_id', versionColumn: 'version',
    readSchema: Type.Object(props, { additionalProperties: false }),
    fieldMappings: Object.keys(specs).map((k) => ({ path: k, id: k, column: k })),
  });
}

const STAGES = ['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const;
const F = (t: FieldSpec['t'], extra: Partial<FieldSpec> = {}): FieldSpec => ({ t, ...extra });
const W = (t: FieldSpec['t'], extra: Partial<FieldSpec> = {}): FieldSpec => ({ t, writable: true, ...extra });

const SPECS: Record<AccessType, Record<string, FieldSpec>> = {
  Deal: {
    id: F('string'), name: W('string'), stage: W('enum', { values: STAGES }), amount: W('integer'),
    close_date: W('string'), next_step: W('string'), owner_id: W('string'), account_id: F('string'),
    primary_contact_id: W('string'), lost_reason: W('string'), management_note: W('string'),
  },
  Account: {
    id: F('string'), name: W('string'), industry: W('string'), website: W('string'), phone: W('string'),
    address: W('string'), description: W('string'), owner_id: W('string'),
    account_code: W('string'), corporate_number: W('string'), customer_type: W('enum', { values: ['prospect', 'customer', 'partner', 'vendor', 'other'] }),
    account_status: W('enum', { values: ['active', 'inactive', 'suspended'] }), billing_address: W('string'), payment_terms: W('string'),
  },
  Contact: {
    id: F('string'), account_id: F('string'), name: W('string'), title: W('string'), department: W('string'),
    email: W('string'), phone: W('string'), mobile: W('string'), is_primary: W('boolean'), owner_id: W('string'),
    reports_to_contact_id: W('string'),
  },
  Quote: {
    id: F('string'), deal_id: F('string'), quote_number: F('string'), title: W('string'), status: F('enum', { values: ['draft', 'pending_approval', 'approved', 'rejected', 'confirmed', 'cancelled'] }),
    valid_until: W('string'), notes: W('string'), subtotal: F('integer'), discount_total: F('integer'), total: F('integer'),
    requires_approval: F('boolean'), content_revision: F('integer'), created_by: F('string'),
  },
  Lead: {
    id: F('string'), company_name: W('string'), contact_name: W('string'), title: W('string'), email: W('string'), phone: W('string'),
    source: W('enum', { values: ['web', 'referral', 'event', 'outbound', 'phone', 'other'] }),
    status: W('enum', { values: ['new', 'working', 'qualified', 'unqualified', 'converted'] }),
    estimated_amount: W('integer'), notes: W('string'), owner_id: W('string'),
  },
  Task: {
    id: F('string'), title: W('string'), kind: W('enum', { values: ['todo', 'call', 'meeting', 'email'] }),
    status: W('enum', { values: ['open', 'done', 'cancelled'] }), priority: W('enum', { values: ['low', 'normal', 'high'] }),
    due_date: W('string'), notes: W('string'), assignee_id: W('string'), deal_id: W('string'), account_id: W('string'),
    contact_id: W('string'), lead_id: W('string'),
  },
  Product: {
    id: F('string'), code: W('string'), name: W('string'), category: W('string'), unit: W('string'),
    unit_price: W('integer'), min_unit_price: W('integer', { nullable: true }), cost_price: W('integer'), default_tax_rate_bp: W('integer'),
    billing_cycle: W('enum', { values: ['one_time', 'monthly', 'annual'] }), description: W('string'), active: W('boolean'),
  },
  NoteDocument: {
    id: F('string'), deal_id: F('string'), account_id: F('string'), title: W('string'), created_by: F('string'),
  },
  Contract: {
    id: F('string'), contract_number: F('string'), account_id: F('string'), deal_id: F('string'), source_quote_id: F('string'),
    title: W('string'), status: W('enum', { values: ['draft', 'active', 'pending_renewal', 'renewed', 'expired', 'cancelled'] }),
    start_date: W('string'), end_date: W('string'), auto_renew: W('boolean'), renewal_notice_days: W('integer'),
    billing_cycle: W('enum', { values: ['one_time', 'monthly', 'annual'] }), total_amount: F('integer'),
    owner_id: W('string'), notes: W('string'),
  },
  InstalledAsset: {
    id: F('string'), asset_code: F('string'), account_id: F('string'), contract_id: W('string'), product_id: F('string'),
    name: W('string'), serial_number: W('string'), quantity: W('integer'),
    status: W('enum', { values: ['planned', 'active', 'maintenance', 'retired'] }),
    installed_at: W('string'), warranty_end_date: W('string'), owner_id: W('string'), notes: W('string'),
  },
  Case: {
    id: F('string'), case_number: F('string'), account_id: F('string'), contact_id: W('string'),
    contract_id: W('string'), asset_id: W('string'), product_id: W('string'),
    subject: W('string'), description: W('string'),
    category: W('enum', { values: ['inquiry', 'complaint', 'defect', 'rma', 'billing', 'other'] }),
    priority: W('enum', { values: ['low', 'normal', 'high', 'urgent'] }),
    status: W('enum', { values: ['new', 'triaging', 'in_progress', 'waiting_customer', 'resolved', 'closed'] }),
    due_at: W('string'), root_cause: W('string'), corrective_action: W('string'),
    action_due_date: W('string'), rma_number: W('string'), owner_id: W('string'),
  },
};

const contracts = Object.fromEntries(ROLES && (Object.keys(SPECS) as AccessType[]).map((t) => [t, makeContract(t, SPECS[t])])) as Record<AccessType, ReturnType<typeof makeContract>>;

type ActionSpec = { direction: 'read' | 'write'; fields: readonly string[] };
type ResConfig = { actions: Record<string, ActionSpec>; grants: Record<Role, Record<string, readonly string[]>> };

const ACTIONS: Record<AccessType, Record<string, ActionSpec>> = {
  Deal: {
    read: { direction: 'read', fields: ['id', 'name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'account_id', 'primary_contact_id', 'lost_reason', 'management_note'] },
    create: { direction: 'write', fields: ['name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'primary_contact_id', 'lost_reason', 'management_note'] },
    update: { direction: 'write', fields: ['name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'primary_contact_id', 'lost_reason', 'management_note'] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  Account: {
    read: { direction: 'read', fields: ['id', 'name', 'industry', 'website', 'phone', 'address', 'description', 'owner_id', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms'] },
    create: { direction: 'write', fields: ['name', 'industry', 'website', 'phone', 'address', 'description', 'owner_id', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms'] },
    update: { direction: 'write', fields: ['name', 'industry', 'website', 'phone', 'address', 'description', 'owner_id', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms'] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  Contact: {
    read: { direction: 'read', fields: ['id', 'account_id', 'name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'owner_id', 'reports_to_contact_id'] },
    create: { direction: 'write', fields: ['account_id', 'name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'owner_id'] },
    update: { direction: 'write', fields: ['name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'owner_id', 'reports_to_contact_id'] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  Quote: {
    read: { direction: 'read', fields: ['id', 'deal_id', 'quote_number', 'title', 'status', 'valid_until', 'notes', 'subtotal', 'discount_total', 'total', 'requires_approval', 'content_revision', 'created_by'] },
    create: { direction: 'write', fields: ['deal_id', 'title', 'valid_until', 'notes'] },
    update: { direction: 'write', fields: ['title', 'valid_until', 'notes'] },
    submit: { direction: 'write', fields: [] }, approve: { direction: 'write', fields: [] }, reject: { direction: 'write', fields: [] },
    withdraw_approval: { direction: 'write', fields: [] }, confirm: { direction: 'write', fields: [] }, cancel: { direction: 'write', fields: [] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  Lead: {
    read: { direction: 'read', fields: ['id', 'company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_id'] },
    create: { direction: 'write', fields: ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_id'] },
    update: { direction: 'write', fields: ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_id'] },
    convert: { direction: 'write', fields: [] }, archive: { direction: 'write', fields: [] },
    import: { direction: 'write', fields: [] }, export: { direction: 'read', fields: [] },
  },
  Task: {
    read: { direction: 'read', fields: ['id', 'title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id'] },
    create: { direction: 'write', fields: ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id'] },
    update: { direction: 'write', fields: ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id'] },
    complete: { direction: 'write', fields: [] }, archive: { direction: 'write', fields: [] },
  },
  Product: {
    read: { direction: 'read', fields: ['id', 'code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active'] },
    create: { direction: 'write', fields: ['code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active'] },
    update: { direction: 'write', fields: ['code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active'] },
    archive: { direction: 'write', fields: [] },
  },
  NoteDocument: {
    read: { direction: 'read', fields: ['id', 'deal_id', 'account_id', 'title', 'created_by'] },
    create: { direction: 'write', fields: ['deal_id', 'account_id', 'title'] },
    update: { direction: 'write', fields: ['title'] },
    archive: { direction: 'write', fields: [] },
  },
  Contract: {
    read: { direction: 'read', fields: ['id', 'contract_number', 'account_id', 'deal_id', 'source_quote_id', 'title', 'status', 'start_date', 'end_date', 'auto_renew', 'renewal_notice_days', 'billing_cycle', 'total_amount', 'owner_id', 'notes'] },
    create: { direction: 'write', fields: ['account_id', 'deal_id', 'source_quote_id', 'title', 'status', 'start_date', 'end_date', 'auto_renew', 'renewal_notice_days', 'billing_cycle', 'owner_id', 'notes'] },
    update: { direction: 'write', fields: ['title', 'status', 'start_date', 'end_date', 'auto_renew', 'renewal_notice_days', 'billing_cycle', 'owner_id', 'notes'] },
    renew: { direction: 'write', fields: [] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  InstalledAsset: {
    read: { direction: 'read', fields: ['id', 'asset_code', 'account_id', 'contract_id', 'product_id', 'name', 'serial_number', 'quantity', 'status', 'installed_at', 'warranty_end_date', 'owner_id', 'notes'] },
    create: { direction: 'write', fields: ['account_id', 'contract_id', 'product_id', 'name', 'serial_number', 'quantity', 'status', 'installed_at', 'warranty_end_date', 'owner_id', 'notes'] },
    update: { direction: 'write', fields: ['contract_id', 'name', 'serial_number', 'quantity', 'status', 'installed_at', 'warranty_end_date', 'owner_id', 'notes'] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
  Case: {
    read: { direction: 'read', fields: ['id', 'case_number', 'account_id', 'contact_id', 'contract_id', 'asset_id', 'product_id', 'subject', 'description', 'category', 'priority', 'status', 'due_at', 'root_cause', 'corrective_action', 'action_due_date', 'rma_number', 'owner_id'] },
    create: { direction: 'write', fields: ['account_id', 'contact_id', 'contract_id', 'asset_id', 'product_id', 'subject', 'description', 'category', 'priority', 'status', 'due_at', 'root_cause', 'corrective_action', 'action_due_date', 'rma_number', 'owner_id'] },
    update: { direction: 'write', fields: ['contact_id', 'contract_id', 'asset_id', 'product_id', 'subject', 'description', 'category', 'priority', 'status', 'due_at', 'root_cause', 'corrective_action', 'action_due_date', 'rma_number', 'owner_id'] },
    archive: { direction: 'write', fields: [] },
    export: { direction: 'read', fields: [] },
  },
};

const DEAL_REP_READ = ['id', 'name', 'stage', 'amount', 'close_date', 'next_step', 'owner_id', 'account_id', 'primary_contact_id', 'lost_reason'] as const;
const DEAL_REP = ['name', 'stage', 'amount', 'close_date', 'next_step', 'primary_contact_id', 'lost_reason'] as const;
const DEAL_MANAGER = [...DEAL_REP, 'owner_id', 'management_note'] as const;
const ACCOUNT_REP = ['name', 'industry', 'website', 'phone', 'address', 'description', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms'] as const;
const ACCOUNT_MANAGER = [...ACCOUNT_REP, 'owner_id'] as const;
const CONTACT_REP_WRITE = ['name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary'] as const;
const CONTACT_MANAGER_WRITE = [...CONTACT_REP_WRITE, 'owner_id'] as const;
const LEAD_REP_WRITE = ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes'] as const;
const LEAD_MANAGER_WRITE = [...LEAD_REP_WRITE, 'owner_id'] as const;
const TASK_WRITE = ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id'] as const;
const TASK_REP_UPDATE = ['title', 'kind', 'status', 'priority', 'due_date', 'notes', 'deal_id', 'account_id', 'contact_id', 'lead_id'] as const;
const PRODUCT_REP_READ = ['id', 'code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active'] as const;
const PRODUCT_MANAGER_READ = [...PRODUCT_REP_READ, 'cost_price'] as const;
const PRODUCT_WRITE = ['code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'cost_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active'] as const;
const QUOTE_WRITE = ['title', 'valid_until', 'notes'] as const;
const CONTRACT_REP_WRITE = ['title', 'status', 'start_date', 'end_date', 'auto_renew', 'renewal_notice_days', 'billing_cycle', 'notes'] as const;
const CONTRACT_MANAGER_WRITE = [...CONTRACT_REP_WRITE, 'owner_id'] as const;
const ASSET_REP_WRITE = ['contract_id', 'name', 'serial_number', 'quantity', 'status', 'installed_at', 'warranty_end_date', 'notes'] as const;
const ASSET_MANAGER_WRITE = [...ASSET_REP_WRITE, 'owner_id'] as const;
const CASE_REP_WRITE = ['contact_id', 'contract_id', 'asset_id', 'product_id', 'subject', 'description', 'category', 'priority', 'status', 'due_at', 'root_cause', 'corrective_action', 'action_due_date', 'rma_number'] as const;
const CASE_MANAGER_WRITE = [...CASE_REP_WRITE, 'owner_id'] as const;

const GRANTS_TABLE: Record<AccessType, Record<Role, Record<string, readonly string[]>>> = {
  Deal: {
    rep: { read: DEAL_REP_READ, create: DEAL_REP, update: DEAL_REP, archive: [] },
    manager: { read: ACTIONS.Deal.read.fields, create: DEAL_MANAGER, update: DEAL_MANAGER, archive: [], export: [] },
    admin: { read: ACTIONS.Deal.read.fields, create: DEAL_MANAGER, update: DEAL_MANAGER, archive: [], export: [] },
  },
  Account: {
    rep: { read: ACTIONS.Account.read.fields, create: ACCOUNT_REP, update: ACCOUNT_REP, archive: [] },
    manager: { read: ACTIONS.Account.read.fields, create: ACCOUNT_MANAGER, update: ACCOUNT_MANAGER, archive: [], export: [] },
    admin: { read: ACTIONS.Account.read.fields, create: ACCOUNT_MANAGER, update: ACCOUNT_MANAGER, archive: [], export: [] },
  },
  Contact: {
    rep: { read: ACTIONS.Contact.read.fields, create: ['account_id', ...CONTACT_REP_WRITE], update: [...CONTACT_REP_WRITE, 'reports_to_contact_id'], archive: [] },
    manager: { read: ACTIONS.Contact.read.fields, create: ['account_id', ...CONTACT_MANAGER_WRITE], update: [...CONTACT_MANAGER_WRITE, 'reports_to_contact_id'], archive: [], export: [] },
    admin: { read: ACTIONS.Contact.read.fields, create: ['account_id', ...CONTACT_MANAGER_WRITE], update: [...CONTACT_MANAGER_WRITE, 'reports_to_contact_id'], archive: [], export: [] },
  },
  Quote: {
    rep: { read: ACTIONS.Quote.read.fields, create: ['deal_id', ...QUOTE_WRITE], update: QUOTE_WRITE, submit: [], withdraw_approval: [], confirm: [], cancel: [], archive: [] },
    manager: { read: ACTIONS.Quote.read.fields, create: ['deal_id', ...QUOTE_WRITE], update: QUOTE_WRITE, submit: [], approve: [], reject: [], withdraw_approval: [], confirm: [], cancel: [], archive: [], export: [] },
    admin: { read: ACTIONS.Quote.read.fields, create: ['deal_id', ...QUOTE_WRITE], update: QUOTE_WRITE, submit: [], approve: [], reject: [], withdraw_approval: [], confirm: [], cancel: [], archive: [], export: [] },
  },
  Lead: {
    rep: { read: ACTIONS.Lead.read.fields, create: LEAD_REP_WRITE, update: LEAD_REP_WRITE, convert: [], archive: [] },
    manager: { read: ACTIONS.Lead.read.fields, create: LEAD_MANAGER_WRITE, update: LEAD_MANAGER_WRITE, convert: [], archive: [], import: [], export: [] },
    admin: { read: ACTIONS.Lead.read.fields, create: LEAD_MANAGER_WRITE, update: LEAD_MANAGER_WRITE, convert: [], archive: [], import: [], export: [] },
  },
  Task: {
    rep: { read: ACTIONS.Task.read.fields, create: TASK_WRITE, update: TASK_REP_UPDATE, complete: [], archive: [] },
    manager: { read: ACTIONS.Task.read.fields, create: TASK_WRITE, update: TASK_WRITE, complete: [], archive: [] },
    admin: { read: ACTIONS.Task.read.fields, create: TASK_WRITE, update: TASK_WRITE, complete: [], archive: [] },
  },
  Product: {
    rep: { read: PRODUCT_REP_READ },
    manager: { read: PRODUCT_MANAGER_READ },
    admin: { read: PRODUCT_MANAGER_READ, create: PRODUCT_WRITE, update: PRODUCT_WRITE, archive: [] },
  },
  NoteDocument: {
    rep: { read: ACTIONS.NoteDocument.read.fields, create: ['deal_id', 'account_id', 'title'], update: ['title'], archive: [] },
    manager: { read: ACTIONS.NoteDocument.read.fields, create: ['deal_id', 'account_id', 'title'], update: ['title'], archive: [] },
    admin: { read: ACTIONS.NoteDocument.read.fields, create: ['deal_id', 'account_id', 'title'], update: ['title'], archive: [] },
  },
  Contract: {
    rep: { read: ACTIONS.Contract.read.fields, create: ['account_id', 'deal_id', 'source_quote_id', ...CONTRACT_REP_WRITE], update: CONTRACT_REP_WRITE, renew: [], archive: [] },
    manager: { read: ACTIONS.Contract.read.fields, create: ['account_id', 'deal_id', 'source_quote_id', ...CONTRACT_MANAGER_WRITE], update: CONTRACT_MANAGER_WRITE, renew: [], archive: [], export: [] },
    admin: { read: ACTIONS.Contract.read.fields, create: ['account_id', 'deal_id', 'source_quote_id', ...CONTRACT_MANAGER_WRITE], update: CONTRACT_MANAGER_WRITE, renew: [], archive: [], export: [] },
  },
  InstalledAsset: {
    rep: { read: ACTIONS.InstalledAsset.read.fields, create: ['account_id', 'product_id', ...ASSET_REP_WRITE], update: ASSET_REP_WRITE, archive: [] },
    manager: { read: ACTIONS.InstalledAsset.read.fields, create: ['account_id', 'product_id', ...ASSET_MANAGER_WRITE], update: ASSET_MANAGER_WRITE, archive: [], export: [] },
    admin: { read: ACTIONS.InstalledAsset.read.fields, create: ['account_id', 'product_id', ...ASSET_MANAGER_WRITE], update: ASSET_MANAGER_WRITE, archive: [], export: [] },
  },
  Case: {
    rep: { read: ACTIONS.Case.read.fields, create: ['account_id', ...CASE_REP_WRITE], update: CASE_REP_WRITE, archive: [] },
    manager: { read: ACTIONS.Case.read.fields, create: ['account_id', ...CASE_MANAGER_WRITE], update: CASE_MANAGER_WRITE, archive: [], export: [] },
    admin: { read: ACTIONS.Case.read.fields, create: ['account_id', ...CASE_MANAGER_WRITE], update: CASE_MANAGER_WRITE, archive: [], export: [] },
  },
};

const TYPE_NAMES = Object.keys(SPECS) as AccessType[];
const CATALOG_ID = 'rock-crm-catalog';
const catalog: CatalogDefinition = {
  id: CATALOG_ID, catalogVersion: 1, revision: 1,
  roles: ROLES.map((id) => ({ id })),
  resourceTypes: TYPE_NAMES.map((t) => ({
    type: t, fields: contracts[t].catalogFields, attributes: [], hardProhibitedFields: [],
    actions: Object.entries(ACTIONS[t]).map(([id, a]) => ({ id, direction: a.direction, fields: [...a.fields] })),
  })),
};

const grants: Grant[] = [];
for (const t of TYPE_NAMES) {
  for (const role of ROLES) {
    for (const [action, fields] of Object.entries(GRANTS_TABLE[t][role])) {
      if (GRANTS_TABLE[t][role][action]) grants.push({ id: `${role}-${t}-${action}`, principalKinds: ['human'], roles: [role], action, subjectType: t, conditions: [], fields: [...fields] });
    }
  }
}

const POLICY_ID = 'rock-crm-policy';
const sha256 = (v: unknown) => 'sha256:' + createHash('sha256').update(JSON.stringify(v)).digest('hex');
const catalogDigest = sha256(catalog);
type CompiledTenantPolicy = { revision: number; epoch: string; overrides: PolicyOverrides; compiled: CompiledPolicy };
const compiledByTenant = new Map<string, CompiledTenantPolicy>();

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/**
 * Validates restrictive policy overrides.
 * - admin is immutable (prevents admin lockout).
 * - Only denyActions / denyFields are permitted on rep / manager (prevents self-escalation,
 *   including granting Quote.approve, Product.create, management_note, or cost_price).
 * - Primary identifier field `id` cannot be denied on reads.
 */
export function validatePolicyOverrides(raw: unknown): PolicyOverrides {
  if (!isPlainRecord(raw)) {
    throw new HttpError(422, '権限ポリシーの上書き設定はオブジェクトで指定してください。', 'VALIDATION_ERROR');
  }
  const out: PolicyOverrides = {};
  for (const [roleKey, roleVal] of Object.entries(raw)) {
    if (roleKey === 'admin') {
      throw new HttpError(422, '管理者（admin）ロールの権限は変更できません（締め出し防止）。', 'ADMIN_LOCKOUT_PREVENTED');
    }
    if (roleKey !== 'rep' && roleKey !== 'manager') {
      throw new HttpError(422, `未知のロールです: ${roleKey}`, 'VALIDATION_ERROR');
    }
    if (!isPlainRecord(roleVal)) {
      throw new HttpError(422, `${roleKey} の設定はオブジェクトで指定してください。`, 'VALIDATION_ERROR');
    }
    const roleOut: RoleOverride = {};
    for (const [sectionKey, sectionVal] of Object.entries(roleVal)) {
      if (sectionKey !== 'denyActions' && sectionKey !== 'denyFields') {
        throw new HttpError(422, `許可されていない権限設定キーです: ${sectionKey}（権限の拡大は許可されていません）`, 'PRIVILEGE_ESCALATION_DENIED');
      }
      if (!isPlainRecord(sectionVal)) {
        throw new HttpError(422, `${roleKey}.${sectionKey} はオブジェクトで指定してください。`, 'VALIDATION_ERROR');
      }
      const normalizedMap: Partial<Record<AccessType, string[]>> = {};
      for (const [resKey, listRaw] of Object.entries(sectionVal)) {
        if (!TYPE_NAMES.includes(resKey as AccessType)) {
          throw new HttpError(422, `未知のリソース種別です: ${resKey}`, 'VALIDATION_ERROR');
        }
        const type = resKey as AccessType;
        if (!Array.isArray(listRaw)) {
          throw new HttpError(422, `${roleKey}.${sectionKey}.${type} は配列で指定してください。`, 'VALIDATION_ERROR');
        }
        const validSet = sectionKey === 'denyActions'
          ? new Set(Object.keys(ACTIONS[type]).filter((a) => a !== 'read'))
          : new Set(OVERRIDABLE_FIELDS[type] ?? []);
        const items = new Set<string>();
        for (const item of listRaw) {
          if (typeof item !== 'string' || !validSet.has(item)) {
            throw new HttpError(422, `${type} で制限可能な${sectionKey === 'denyActions' ? '操作' : '項目'}ではありません: ${String(item)}`, 'VALIDATION_ERROR');
          }
          items.add(item);
        }
        if (items.size > 0) normalizedMap[type] = [...items].sort();
      }
      if (Object.keys(normalizedMap).length > 0) roleOut[sectionKey] = normalizedMap;
    }
    if (Object.keys(roleOut).length > 0) out[roleKey] = roleOut;
  }
  return out;
}

function buildEffectiveGrants(overrides: PolicyOverrides): Grant[] {
  const effective: Grant[] = [];
  for (const t of TYPE_NAMES) {
    for (const role of ROLES) {
      const roleOverride = role === 'admin' ? undefined : overrides[role];
      const deniedActions = new Set(roleOverride?.denyActions?.[t] ?? []);
      const deniedFields = new Set(roleOverride?.denyFields?.[t] ?? []);
      for (const [action, baseFields] of Object.entries(GRANTS_TABLE[t][role])) {
        if (!baseFields) continue;
        if (deniedActions.has(action)) continue;
        const fields = deniedFields.size > 0
          ? baseFields.filter((f) => f === 'id' || !deniedFields.has(f))
          : [...baseFields];
        effective.push({
          id: `${role}-${t}-${action}`,
          principalKinds: ['human'],
          roles: [role],
          action,
          subjectType: t,
          conditions: [],
          fields,
        });
      }
    }
  }
  return effective;
}

function compileTenantPolicy(tenantId: string, revision: number, epoch: string, overrides: PolicyOverrides): CompiledTenantPolicy {
  const effectiveGrants = buildEffectiveGrants(overrides);
  const policy: PolicyDefinition = {
    schemaVersion: 1, semanticsVersion: SEMANTICS, id: POLICY_ID, tenantId, revision, mandatoryDenies: [], grants: effectiveGrants,
  };
  let result: ReturnType<typeof compilePolicy>;
  try {
    result = compilePolicy(
      policy, { id: policy.id, revision: policy.revision, digest: sha256({ policy, tenantId, epoch }), semanticsVersion: SEMANTICS },
      catalog, { id: catalog.id, revision: catalog.revision, digest: catalogDigest }, createCaslProvider(),
    );
  } catch {
    throw new HttpError(503, '権限設定を読み込めませんでした。', 'ACCESSKIT_COMPILE_ERROR');
  }
  if (result.status !== 'ok') throw new Error('AccessKit policy compilation failed: ' + JSON.stringify(result));
  return { revision, epoch, overrides, compiled: result.compiled };
}

/** Verifies that a policy override compiles cleanly with AccessKit without updating the cache. */
export function verifyTenantPolicyCompiles(tenantId: string, revision: number, epoch: string, overrides: PolicyOverrides): void {
  const validated = validatePolicyOverrides(overrides ?? {});
  compileTenantPolicy(tenantId, revision, epoch, validated);
}

/** Applies a persisted dynamic policy snapshot for a tenant monotonically (never rolls back revision). */
export function applyTenantPolicySnapshot(tenantId: string, snapshot: TenantPolicySnapshot): void {
  const hit = compiledByTenant.get(tenantId);
  if (hit && snapshot.policyRevision < hit.revision) return;
  if (hit && hit.revision === snapshot.policyRevision && hit.epoch === snapshot.accessEpoch) return;
  const validated = validatePolicyOverrides(snapshot.overrides ?? {});
  compiledByTenant.set(tenantId, compileTenantPolicy(tenantId, snapshot.policyRevision, snapshot.accessEpoch, validated));
}

/** Evicts a tenant's cached compiled policy so the next request recompiles from DB/baseline. */
export function invalidateTenantPolicy(tenantId: string): void {
  compiledByTenant.delete(tenantId);
}

/** Returns the active revision, epoch, and overrides cached for a tenant. */
export function getTenantPolicyMeta(tenantId: string): TenantPolicySnapshot {
  const hit = compiledByTenant.get(tenantId);
  if (!hit) return { policyRevision: 1, accessEpoch: EPOCH, overrides: {} };
  return { policyRevision: hit.revision, accessEpoch: hit.epoch, overrides: hit.overrides };
}

/** Returns baseline resource x role x actions/fields metadata for the admin Access Policy UI. */
export function getBaselineActionMatrix() {
  return TYPE_NAMES.map((type) => ({
    resource: type,
    actions: Object.keys(ACTIONS[type]),
    overridableActions: Object.keys(ACTIONS[type]).filter((a) => a !== 'read'),
    fields: Object.keys(SPECS[type]),
    overridableFields: [...(OVERRIDABLE_FIELDS[type] ?? [])],
    lockedFields: [...(LOCKED_SENSITIVE_FIELDS[type] ?? [])],
    roleGrants: {
      rep: Object.fromEntries(Object.entries(GRANTS_TABLE[type].rep).map(([a, f]) => [a, [...f]])),
      manager: Object.fromEntries(Object.entries(GRANTS_TABLE[type].manager).map(([a, f]) => [a, [...f]])),
      admin: Object.fromEntries(Object.entries(GRANTS_TABLE[type].admin).map(([a, f]) => [a, [...f]])),
    },
  }));
}

/** Compiles once per tenant at first use. Any policy error fails closed. */
export function policyFor(tenantId: string): CompiledPolicy {
  const hit = compiledByTenant.get(tenantId);
  if (hit) return hit.compiled;
  const compiled = compileTenantPolicy(tenantId, 1, EPOCH, {});
  compiledByTenant.set(tenantId, compiled);
  return compiled.compiled;
}

export function principalOf(ctx: Ctx): PrincipalSnapshot {
  const epoch = compiledByTenant.get(ctx.tenantId)?.epoch ?? EPOCH;
  // Higher roles in Rock strictly subsume lower baseline grants (admin ⊇ manager ⊇ rep).
  // Evaluating the single highest effective role ensures manager-scoped denies cannot be bypassed via additive `rep`.
  const rawRoles = ctx.roles ?? ['rep'];
  const effectiveRoles: string[] = rawRoles.includes('admin')
    ? ['admin']
    : rawRoles.includes('manager')
      ? ['manager']
      : rawRoles.includes('rep')
        ? ['rep']
        : [...rawRoles];
  return { id: ctx.userId, kind: 'human', tenantId: ctx.tenantId, active: true, membershipActive: true, roles: effectiveRoles, accessEpoch: epoch };
}

function probe(type: AccessType, ctx: Ctx): ResourceSnapshot {
  return { type, id: `probe-${type}`, tenantId: ctx.tenantId, version: '1', attributes: {} };
}

function snapshot(type: AccessType, ctx: Ctx, row: { id: string; version: number; tenant_id?: string }): ResourceSnapshot {
  // The row's own tenant is used so AccessKit rejects a cross-tenant resource with TENANT_MISMATCH.
  return { type, id: String(row.id), tenantId: row.tenant_id ?? ctx.tenantId, version: String(row.version), attributes: {} };
}

function rawDecision(ctx: Ctx, type: AccessType, action: string, resource: ResourceSnapshot): AuthorizationDecision {
  const epoch = compiledByTenant.get(ctx.tenantId)?.epoch ?? EPOCH;
  return authorize(policyFor(ctx.tenantId), { principal: principalOf(ctx), resource, action, expectedAccessEpoch: epoch });
}

export type AccessDecision = { allow: boolean; fields: string[]; reasonCode?: string };

/** Action-level check (rows are filtered separately by layer 2). Unknown resources/actions fail closed. */
export function check(ctx: Ctx, type: AccessType, action: string, row?: { id: string; version: number; tenant_id?: string }): AccessDecision {
  try {
    const r = row ? snapshot(type, ctx, row) : probe(type, ctx);
    const d = rawDecision(ctx, type, action, r);
    return d.outcome === 'allow' ? { allow: true, fields: [...d.fields] } : { allow: false, fields: [], reasonCode: d.reasonCode };
  } catch (e) {
    return { allow: false, fields: [], reasonCode: 'ACCESSKIT_ERROR' };
  }
}

/**
 * Evaluates an AccessKit decision strictly against the caller-provided immutable DB policy snapshot.
 * Never reads or mutates the process-global compiledByTenant cache.
 */
export function checkWithPolicySnapshot(
  ctx: Ctx,
  policySnap: TenantPolicySnapshot,
  type: AccessType,
  action: string,
  row?: { id: string; version: number; tenant_id?: string },
): AccessDecision {
  try {
    const compiled = compileTenantPolicy(ctx.tenantId, policySnap.policyRevision, policySnap.accessEpoch, policySnap.overrides ?? {});
    const r = row ? snapshot(type, ctx, row) : probe(type, ctx);
    const principal = { ...principalOf(ctx), accessEpoch: compiled.epoch };
    const d = authorize(compiled.compiled, { principal, resource: r, action, expectedAccessEpoch: compiled.epoch });
    return d.outcome === 'allow' ? { allow: true, fields: [...d.fields] } : { allow: false, fields: [], reasonCode: d.reasonCode };
  } catch {
    return { allow: false, fields: [], reasonCode: 'ACCESSKIT_ERROR' };
  }
}

export function allowed(ctx: Ctx, type: AccessType, action: string): boolean {
  return check(ctx, type, action).allow;
}

const MESSAGES: Record<string, string> = {
  NO_GRANT: 'この操作を行う権限がありません。',
  FIELD_NOT_ALLOWED: 'この項目を変更する権限がありません。',
  UNKNOWN_FIELD: 'この項目は変更できません。',
  INVALID_VALUE: '入力の型が正しくありません。',
  INVALID_INPUT: '入力の形が正しくありません。',
  BINDING_MISMATCH: '権限の確認に失敗しました。',
  STALE_CONTEXT: '権限が更新された可能性があります。もう一度お試しください。',
  INACTIVE: 'このアカウントは無効です。',
};

function denyStatus(reasonCode: string | undefined): HttpError {
  const code = reasonCode ?? 'NO_GRANT';
  if (['FIELD_NOT_ALLOWED', 'UNKNOWN_FIELD', 'INVALID_VALUE', 'INVALID_INPUT'].includes(code)) return new HttpError(422, MESSAGES[code] ?? '入力を受け付けられません。', code);
  return new HttpError(403, MESSAGES[code] ?? 'この操作を行う権限がありません。', code);
}

/** Throws 403/422 when AccessKit does not allow the action. Returns the granted fields. */
export function assertAllowed(ctx: Ctx, type: AccessType, action: string, row?: { id: string; version: number; tenant_id?: string }): string[] {
  const d = check(ctx, type, action, row);
  if (!d.allow) throw denyStatus(d.reasonCode);
  return d.fields;
}

/**
 * Validates a partial update with AccessKit validateWrite against the locked row's version.
 * Returns only the allowed, type-checked changes. Domain checks (enum ranges, existence) still run in the usecase.
 */
export function validatePatch(ctx: Ctx, type: AccessType, row: { id: string; version: number; tenant_id: string }, raw: Record<string, unknown>): Record<string, unknown> {
  const res = snapshot(type, ctx, row);
  let d: AuthorizationDecision;
  try { d = rawDecision(ctx, type, 'update', res); } catch (e) { throw new HttpError(403, 'この操作を行う権限がありません。', 'ACCESSKIT_ERROR'); }
  if (d.outcome !== 'allow') throw denyStatus(d.reasonCode);
  if (!Object.keys(raw).length) throw new HttpError(422, MESSAGES.INVALID_INPUT, 'INVALID_INPUT');
  const target: WriteTarget = { type: res.type, id: res.id, tenantId: res.tenantId, version: res.version, action: 'update' };
  const v = validateWrite(policyFor(ctx.tenantId), d, target, raw);
  if (v.status !== 'ok') throw denyStatus(v.reasonCode);
  return { ...v.changes } as Record<string, unknown>;
}

/** Projects the fields this caller may read. Returns null if AccessKit refuses. */
export function projectRow(ctx: Ctx, type: AccessType, row: { id: string; version: number; tenant_id: string }, values: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const res = snapshot(type, ctx, row);
    const d = rawDecision(ctx, type, 'read', res);
    if (d.outcome !== 'allow') return null;
    const p = projectRead(policyFor(ctx.tenantId), d, { type: res.type, id: res.id, tenantId: res.tenantId, version: res.version, values });
    if (p.status !== 'ok') return null;
    return { ...p.dto } as Record<string, unknown>;
  } catch (e) {
    return null;
  }
}

/** Action-level capabilities for the signed-in user, for menus and buttons. */
export function capabilitiesFor(ctx: Ctx): Record<AccessType, Record<string, boolean>> {
  const out = {} as Record<AccessType, Record<string, boolean>>;
  for (const t of TYPE_NAMES) {
    const map: Record<string, boolean> = {};
    for (const action of Object.keys(ACTIONS[t])) map[action] = check(ctx, t, action).allow;
    out[t] = map;
  }
  return out;
}

/** Raw values AccessKit sees for a deal row. Null UUIDs become '' because catalog scalars are strings. */
export function dealAccessValues(row: Record<string, any>): Record<string, unknown> {
  return {
    id: String(row.id), name: String(row.name), stage: String(row.stage), amount: Number(row.amount),
    close_date: String(row.close_date), next_step: String(row.next_step ?? ''), owner_id: String(row.owner_id),
    account_id: String(row.account_id), primary_contact_id: row.primary_contact_id ? String(row.primary_contact_id) : '',
    lost_reason: String(row.lost_reason ?? ''), management_note: String(row.management_note ?? ''),
  };
}

export function accessPolicySummary() {
  return { semanticsVersion: SEMANTICS, catalogId: CATALOG_ID, catalogRevision: 1, policyId: POLICY_ID, policyRevision: 1, provider: '@accesskit/provider-casl@0.1.0', epoch: EPOCH, roles: ROLES, catalogDigest, resourceTypes: TYPE_NAMES, grantCount: grants.length };
}
