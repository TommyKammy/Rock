// Read-only past merge-orphan inspection CLI.
// Scans every tenant in its own transaction (checking current_setting('rock.tenant_id', true)) using the
// least-privilege app role, never mutates data, and prints counts only to stdout (IDs go only to an optional
// operator-local snapshot file for before/after set comparison).
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Db, openAppDb, resolveAppDbConfig, runWithTenant } from '@rock/db';
import { isUuid } from './validation.ts';

export type DbIdentity = {
  database: string;
  oid: string;
  serverAddr: string | null;
  serverPort: number | null;
};

export type TenantCounts = {
  tenantId: string;
  orphanRefs: Record<string, number>;
  orphanTotal: number;
  normalParentRefs: number;
  restoredMergedAccounts: number;
  restoredMergedContacts: number;
  restoredParentRefAnomalies: number;
  uncheckableAudits: number;
  uncheckableEntries: number;
};

export type OrphanSnapshot = {
  schemaVersion: 1;
  inspectedAt: string;
  verified: boolean;
  status: 'verified' | 'unverified';
  connection: {
    configured: { host: string; port: number; database: string };
    db: DbIdentity | null;
  };
  listedTenantCount: number;
  inspectedTenantCount: number;
  tenants: string[];
  failedTenants: Array<{ tenantId: string; reason: string }>;
  orphanRefKeys: string[];
  normalParentRefKeys: string[];
  restoredMergedAccountKeys: string[];
  restoredMergedContactKeys: string[];
  restoredParentRefAnomalyKeys: string[];
  perTenant: TenantCounts[];
};

export type PublicComparisonReport = {
  verified: boolean;
  status: 'verified' | 'unverified';
  reasons: string[];
  baselineInspectedAt: string | null;
  currentInspectedAt: string;
  connectionMatch: boolean;
  tenantScopeMatch: boolean;
  addedTenantCount: number | null;
  missingTenantCount: number | null;
  existingCount: number | null;
  newCount: number | null;
  resolvedCount: number | null;
};

export type PublicInspectReport = {
  verified: boolean;
  status: 'verified' | 'unverified';
  reasons: string[];
  inspectedAt: string;
  listedTenantCount: number;
  inspectedTenantCount: number;
  failedTenantCount: number;
  totals: {
    orphanTotal: number;
    orphanByTable: Record<string, number>;
    normalParentRefs: number;
    restoredMergedAccounts: number;
    restoredMergedContacts: number;
    restoredParentRefAnomalies: number;
    uncheckableAudits: number;
    uncheckableEntries: number;
  };
  comparison?: PublicComparisonReport;
};

function makeRefKey(tenantId: string, table: string, recordId: string, column: string, targetId: string): string {
  return `${tenantId}|${table}|${recordId}|${column}|${targetId}`;
}

const ALLOWED_REASON_CODES = new Set([
  'db_meta_failed',
  'tenant_inspection_failed',
  'tenant_inspection_incomplete',
  'uncheckable_audit_entries',
  'baseline_invalid',
  'baseline_unverified',
  'current_unverified',
  'connection_mismatch',
  'tenant_scope_mismatch',
]);

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isCanonicalIsoUtc(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_UTC_RE.test(v)) return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime()) && d.toISOString() === v;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function parseUuidArrayFromAudit(detail: unknown): { ids: string[]; uncheckableAudit: boolean; uncheckableEntries: number } {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return { ids: [], uncheckableAudit: true, uncheckableEntries: 0 };
  }
  const raw = (detail as Record<string, unknown>).mergedIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ids: [], uncheckableAudit: true, uncheckableEntries: 0 };
  }
  const ids: string[] = [];
  let badCount = 0;
  for (const item of raw) {
    if (typeof item === 'string' && isUuid(item)) ids.push(item.toLowerCase());
    else badCount += 1;
  }
  return { ids, uncheckableAudit: false, uncheckableEntries: badCount };
}

function sameDbIdentity(a: DbIdentity | null, b: DbIdentity | null): boolean {
  if (!a || !b) return false;
  return a.database === b.database && a.oid === b.oid && a.serverAddr === b.serverAddr && a.serverPort === b.serverPort;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isDbIdentity(v: unknown): v is DbIdentity {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.database === 'string'
    && typeof o.oid === 'string'
    && (o.serverAddr === null || typeof o.serverAddr === 'string')
    && (o.serverPort === null || (typeof o.serverPort === 'number' && Number.isInteger(o.serverPort)));
}

const ORPHAN_TABLE_COLUMNS = new Map<string, Set<string>>([
  ['deal', new Set(['account_id', 'primary_contact_id'])],
  ['contact', new Set(['account_id', 'reports_to_contact_id'])],
  ['lead', new Set(['converted_account_id', 'converted_contact_id'])],
  ['contract', new Set(['account_id'])],
  ['installed_asset', new Set(['account_id'])],
  ['case', new Set(['account_id', 'contact_id'])],
  ['task', new Set(['account_id', 'contact_id'])],
  ['note_document', new Set(['account_id'])],
  ['attachment', new Set(['object_id'])],
  ['account', new Set(['parent_account_id'])],
  ['deal_contact_role', new Set(['contact_id'])],
]);

function isCanonicalLowerUuid(v: string): boolean {
  return isUuid(v) && v === v.toLowerCase();
}

function parseAndValidateRefKeys(
  v: unknown,
  tenantSet: Set<string>,
  kind: 'orphan' | 'normal_parent' | 'restored_account' | 'restored_contact' | 'restored_parent',
  seenSourceKeys: Set<string>,
): { valid: boolean; perTenantCounts: Map<string, number>; perTenantTableCounts: Map<string, Record<string, number>> } {
  const perTenantCounts = new Map<string, number>();
  const perTenantTableCounts = new Map<string, Record<string, number>>();
  if (!Array.isArray(v)) return { valid: false, perTenantCounts, perTenantTableCounts };
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== 'string' || seen.has(item)) return { valid: false, perTenantCounts, perTenantTableCounts };
    const parts = item.split('|');
    if (parts.length !== 5) return { valid: false, perTenantCounts, perTenantTableCounts };
    const [tenantId, table, recordId, column, targetId] = parts;
    if (!tenantId || !table || !recordId || !column || !targetId) return { valid: false, perTenantCounts, perTenantTableCounts };
    if (!tenantSet.has(tenantId) || !isCanonicalLowerUuid(recordId) || !isCanonicalLowerUuid(targetId)) {
      return { valid: false, perTenantCounts, perTenantTableCounts };
    }
    if (kind === 'orphan') {
      if (table === 'custom_object_record') {
        if (!/^values\.[a-z][a-z0-9_]{0,39}$/.test(column)) return { valid: false, perTenantCounts, perTenantTableCounts };
      } else {
        const cols = ORPHAN_TABLE_COLUMNS.get(table);
        if (!cols || !cols.has(column)) return { valid: false, perTenantCounts, perTenantTableCounts };
      }
    } else if (kind === 'normal_parent' || kind === 'restored_parent') {
      if (table !== 'account' || column !== 'parent_account_id') return { valid: false, perTenantCounts, perTenantTableCounts };
    } else if (kind === 'restored_account') {
      if (table !== 'account' || column !== 'archived_at' || recordId !== targetId) return { valid: false, perTenantCounts, perTenantTableCounts };
    } else if (kind === 'restored_contact') {
      if (table !== 'contact' || column !== 'archived_at' || recordId !== targetId) return { valid: false, perTenantCounts, perTenantTableCounts };
    }
    const sourceKey = `${tenantId}|${table}|${recordId}|${column}`;
    if (seenSourceKeys.has(sourceKey)) return { valid: false, perTenantCounts, perTenantTableCounts };
    seenSourceKeys.add(sourceKey);
    seen.add(item);
    perTenantCounts.set(tenantId, (perTenantCounts.get(tenantId) ?? 0) + 1);
    const tblMap = perTenantTableCounts.get(tenantId) ?? {};
    tblMap[table] = (tblMap[table] ?? 0) + 1;
    perTenantTableCounts.set(tenantId, tblMap);
  }
  return { valid: true, perTenantCounts, perTenantTableCounts };
}

function mapsEqualCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a).filter((k) => a[k] !== 0).sort();
  const keysB = Object.keys(b).filter((k) => b[k] !== 0).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    if (keysA[i] !== keysB[i] || a[keysA[i]!] !== b[keysB[i]!]) return false;
  }
  return true;
}

function isValidTenantCounts(v: unknown, tenantSet: Set<string>): v is TenantCounts {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.tenantId !== 'string' || !tenantSet.has(o.tenantId)) return false;
  if (!o.orphanRefs || typeof o.orphanRefs !== 'object' || Array.isArray(o.orphanRefs)) return false;
  let refSum = 0;
  for (const [k, count] of Object.entries(o.orphanRefs as Record<string, unknown>)) {
    if (!k || !isNonNegInt(count)) return false;
    if (k !== 'custom_object_record' && !ORPHAN_TABLE_COLUMNS.has(k)) return false;
    refSum += count;
  }
  if (!isNonNegInt(o.orphanTotal) || o.orphanTotal !== refSum) return false;
  if (!isNonNegInt(o.normalParentRefs)) return false;
  if (!isNonNegInt(o.restoredMergedAccounts)) return false;
  if (!isNonNegInt(o.restoredMergedContacts)) return false;
  if (!isNonNegInt(o.restoredParentRefAnomalies)) return false;
  if (!isNonNegInt(o.uncheckableAudits)) return false;
  if (!isNonNegInt(o.uncheckableEntries)) return false;
  return true;
}

function isConfiguredConnection(v: unknown): v is { host: string; port: number; database: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.host === 'string' && o.host.trim().length > 0
    && typeof o.port === 'number' && Number.isInteger(o.port) && o.port >= 1 && o.port <= 65_535
    && typeof o.database === 'string' && o.database.trim().length > 0;
}

function sameConfiguredConnection(
  a: { host: string; port: number; database: string },
  b: { host: string; port: number; database: string },
): boolean {
  return a.host === b.host && a.port === b.port && a.database === b.database;
}

export function isValidOrphanSnapshot(v: unknown): v is OrphanSnapshot {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (o.schemaVersion !== 1) return false;
  if (!isCanonicalIsoUtc(o.inspectedAt)) return false;
  if (typeof o.verified !== 'boolean') return false;
  if (o.status !== 'verified' && o.status !== 'unverified') return false;
  if (o.verified !== (o.status === 'verified')) return false;
  if (!o.connection || typeof o.connection !== 'object' || Array.isArray(o.connection)) return false;
  const conn = o.connection as Record<string, unknown>;
  if (!isConfiguredConnection(conn.configured)) return false;
  if (conn.db !== null && !isDbIdentity(conn.db)) return false;
  if (!isNonNegInt(o.listedTenantCount) || !isNonNegInt(o.inspectedTenantCount)) return false;
  if (!isStringArray(o.tenants)) return false;
  const tenantSet = new Set<string>();
  for (const t of o.tenants) {
    if (!isCanonicalLowerUuid(t) || tenantSet.has(t)) return false;
    tenantSet.add(t);
  }
  if (o.tenants.length !== o.listedTenantCount) return false;

  if (!Array.isArray(o.failedTenants)) return false;
  for (const ft of o.failedTenants) {
    if (!ft || typeof ft !== 'object' || Array.isArray(ft)) return false;
    const f = ft as Record<string, unknown>;
    if (typeof f.tenantId !== 'string' || typeof f.reason !== 'string') return false;
  }

  if (!Array.isArray(o.perTenant)) return false;
  const perTenantById = new Map<string, TenantCounts>();
  let uncheckableAuditSum = 0;
  let uncheckableEntrySum = 0;
  for (const item of o.perTenant) {
    if (!isValidTenantCounts(item, tenantSet) || perTenantById.has(item.tenantId)) return false;
    perTenantById.set(item.tenantId, item);
    uncheckableAuditSum += item.uncheckableAudits;
    uncheckableEntrySum += item.uncheckableEntries;
  }
  if (o.perTenant.length !== o.inspectedTenantCount) return false;

  const seenSourceKeys = new Set<string>();
  const orphanParsed = parseAndValidateRefKeys(o.orphanRefKeys, tenantSet, 'orphan', seenSourceKeys);
  const normalParsed = parseAndValidateRefKeys(o.normalParentRefKeys, tenantSet, 'normal_parent', seenSourceKeys);
  const restoredAccParsed = parseAndValidateRefKeys(o.restoredMergedAccountKeys, tenantSet, 'restored_account', seenSourceKeys);
  const restoredCtParsed = parseAndValidateRefKeys(o.restoredMergedContactKeys, tenantSet, 'restored_contact', seenSourceKeys);
  const restoredParentParsed = parseAndValidateRefKeys(o.restoredParentRefAnomalyKeys, tenantSet, 'restored_parent', seenSourceKeys);
  if (!orphanParsed.valid || !normalParsed.valid || !restoredAccParsed.valid || !restoredCtParsed.valid || !restoredParentParsed.valid) {
    return false;
  }

  // Cross-check restored account/contact sets against orphan, co-merged parent, and restored-parent anomaly keys.
  const restoredAccountsByTenant = new Map<string, Set<string>>();
  for (const key of o.restoredMergedAccountKeys as string[]) {
    const [tid, , id] = key.split('|');
    const set = restoredAccountsByTenant.get(tid!) ?? new Set<string>();
    set.add(id!);
    restoredAccountsByTenant.set(tid!, set);
  }
  const restoredContactsByTenant = new Map<string, Set<string>>();
  for (const key of o.restoredMergedContactKeys as string[]) {
    const [tid, , id] = key.split('|');
    const set = restoredContactsByTenant.get(tid!) ?? new Set<string>();
    set.add(id!);
    restoredContactsByTenant.set(tid!, set);
  }
  const ACCOUNT_TARGET_COLS = new Map<string, Set<string>>([
    ['deal', new Set(['account_id'])],
    ['contact', new Set(['account_id'])],
    ['lead', new Set(['converted_account_id'])],
    ['contract', new Set(['account_id'])],
    ['installed_asset', new Set(['account_id'])],
    ['case', new Set(['account_id'])],
    ['task', new Set(['account_id'])],
    ['note_document', new Set(['account_id'])],
    ['account', new Set(['parent_account_id'])],
  ]);
  const CONTACT_TARGET_COLS = new Map<string, Set<string>>([
    ['contact', new Set(['reports_to_contact_id'])],
    ['deal', new Set(['primary_contact_id'])],
    ['lead', new Set(['converted_contact_id'])],
    ['case', new Set(['contact_id'])],
    ['task', new Set(['contact_id'])],
    ['deal_contact_role', new Set(['contact_id'])],
  ]);
  for (const key of o.orphanRefKeys as string[]) {
    const [tid, table, recordId, col, targetId] = key.split('|');
    const isAccTarget = (table === 'custom_object_record') || (ACCOUNT_TARGET_COLS.get(table!)?.has(col!) ?? false);
    const isCtTarget = CONTACT_TARGET_COLS.get(table!)?.has(col!) ?? false;
    if (isAccTarget && restoredAccountsByTenant.get(tid!)?.has(targetId!)) return false;
    if (isCtTarget && restoredContactsByTenant.get(tid!)?.has(targetId!)) return false;
    if (table === 'account' && col === 'parent_account_id' && restoredAccountsByTenant.get(tid!)?.has(recordId!)) return false;
  }
  for (const key of o.normalParentRefKeys as string[]) {
    const [tid, , childId, , parentId] = key.split('|');
    const restoredAcc = restoredAccountsByTenant.get(tid!);
    if (restoredAcc?.has(childId!) || restoredAcc?.has(parentId!)) return false;
  }
  for (const key of o.restoredParentRefAnomalyKeys as string[]) {
    const [tid, , childId, , parentId] = key.split('|');
    const restoredAcc = restoredAccountsByTenant.get(tid!);
    if (!restoredAcc?.has(childId!) && !restoredAcc?.has(parentId!)) return false;
  }

  // Ensure every ref key belongs to an inspected tenant, and per-tenant/per-table counts match exactly.
  for (const parsed of [orphanParsed, normalParsed, restoredAccParsed, restoredCtParsed, restoredParentParsed]) {
    for (const tid of parsed.perTenantCounts.keys()) {
      if (!perTenantById.has(tid)) return false;
    }
  }
  for (const [tid, tc] of perTenantById.entries()) {
    if ((orphanParsed.perTenantCounts.get(tid) ?? 0) !== tc.orphanTotal) return false;
    if (!mapsEqualCounts(orphanParsed.perTenantTableCounts.get(tid) ?? {}, tc.orphanRefs)) return false;
    if ((normalParsed.perTenantCounts.get(tid) ?? 0) !== tc.normalParentRefs) return false;
    if ((restoredAccParsed.perTenantCounts.get(tid) ?? 0) !== tc.restoredMergedAccounts) return false;
    if ((restoredCtParsed.perTenantCounts.get(tid) ?? 0) !== tc.restoredMergedContacts) return false;
    if ((restoredParentParsed.perTenantCounts.get(tid) ?? 0) !== tc.restoredParentRefAnomalies) return false;
  }

  if (o.verified) {
    if (conn.db === null) return false;
    if ((conn.configured as { database: string }).database !== (conn.db as DbIdentity).database) return false;
    if (o.failedTenants.length !== 0) return false;
    if (o.inspectedTenantCount !== o.listedTenantCount) return false;
    if (uncheckableAuditSum !== 0 || uncheckableEntrySum !== 0) return false;
  }
  return true;
}

export function compareSnapshots(baseline: unknown, current: OrphanSnapshot): PublicComparisonReport {
  if (!isValidOrphanSnapshot(baseline)) {
    return {
      verified: false,
      status: 'unverified',
      reasons: ['baseline_invalid', ...(current.verified ? [] : ['current_unverified'])],
      baselineInspectedAt: null,
      currentInspectedAt: current.inspectedAt,
      connectionMatch: false,
      tenantScopeMatch: false,
      addedTenantCount: null,
      missingTenantCount: null,
      existingCount: null,
      newCount: null,
      resolvedCount: null,
    };
  }

  const reasons: string[] = [];
  if (!baseline.verified) reasons.push('baseline_unverified');
  if (!current.verified) reasons.push('current_unverified');
  const connectionMatch = sameDbIdentity(baseline.connection.db, current.connection.db)
    && sameConfiguredConnection(baseline.connection.configured, current.connection.configured);
  if (!connectionMatch) reasons.push('connection_mismatch');
  const baseTenants = new Set(baseline.tenants);
  const curTenants = new Set(current.tenants);
  const addedCount = [...curTenants].filter((t) => !baseTenants.has(t)).length;
  const missingCount = [...baseTenants].filter((t) => !curTenants.has(t)).length;
  const tenantScopeMatch = addedCount === 0 && missingCount === 0;
  if (!tenantScopeMatch) reasons.push('tenant_scope_mismatch');

  if (reasons.length > 0) {
    return {
      verified: false,
      status: 'unverified',
      reasons,
      baselineInspectedAt: baseline.inspectedAt,
      currentInspectedAt: current.inspectedAt,
      connectionMatch,
      tenantScopeMatch,
      addedTenantCount: addedCount,
      missingTenantCount: missingCount,
      existingCount: null,
      newCount: null,
      resolvedCount: null,
    };
  }

  const baseSet = new Set(baseline.orphanRefKeys);
  const curSet = new Set(current.orphanRefKeys);
  let existingCount = 0;
  let newCount = 0;
  let resolvedCount = 0;
  for (const k of curSet) {
    if (baseSet.has(k)) existingCount += 1;
    else newCount += 1;
  }
  for (const k of baseSet) {
    if (!curSet.has(k)) resolvedCount += 1;
  }
  return {
    verified: true,
    status: 'verified',
    reasons: [],
    baselineInspectedAt: baseline.inspectedAt,
    currentInspectedAt: current.inspectedAt,
    connectionMatch: true,
    tenantScopeMatch: true,
    addedTenantCount: 0,
    missingTenantCount: 0,
    existingCount,
    newCount,
    resolvedCount,
  };
}

async function inspectOneTenant(db: Db, tenantId: string): Promise<{
  counts: TenantCounts;
  orphanRefKeys: string[];
  normalParentRefKeys: string[];
  restoredMergedAccountKeys: string[];
  restoredMergedContactKeys: string[];
  restoredParentRefAnomalyKeys: string[];
}> {
  return runWithTenant(tenantId, () => db.read(async (q) => {
    const activeTenant = String((await q("select current_setting('rock.tenant_id', true) as t")).rows[0]?.t ?? '');
    if (activeTenant.toLowerCase() !== tenantId.toLowerCase()) {
      throw new Error(`tenant_setting_mismatch:${activeTenant || 'empty'}`);
    }

    const audits = (await q(
      `select action, detail from rock.audit_event
        where tenant_id = $1 and outcome = 'success' and action in ('account.merge', 'contact.merge')
        order by id`,
      [tenantId],
    )).rows;

    let uncheckableAudits = 0;
    let uncheckableEntries = 0;
    const mergedAccountSet = new Set<string>();
    const mergedContactSet = new Set<string>();
    const accountMergeGroups: Set<string>[] = [];

    for (const a of audits) {
      const parsed = parseUuidArrayFromAudit(a.detail);
      if (parsed.uncheckableAudit) uncheckableAudits += 1;
      uncheckableEntries += parsed.uncheckableEntries;
      if (a.action === 'account.merge') {
        const group = new Set(parsed.ids);
        if (group.size > 0) accountMergeGroups.push(group);
        for (const id of parsed.ids) mergedAccountSet.add(id);
      } else {
        for (const id of parsed.ids) mergedContactSet.add(id);
      }
    }

    const mergedAccounts = [...mergedAccountSet].sort();
    const mergedContacts = [...mergedContactSet].sort();

    // Check which merged IDs are still archived vs restored (currently active)
    const archivedAccountSet = new Set<string>();
    const restoredMergedAccountKeys: string[] = [];
    if (mergedAccounts.length > 0) {
      const rows = (await q(
        'select id, archived_at from rock.account where tenant_id = $1 and id = any($2::uuid[])',
        [tenantId, mergedAccounts],
      )).rows;
      for (const r of rows) {
        const id = String(r.id).toLowerCase();
        if (r.archived_at !== null) archivedAccountSet.add(id);
        else restoredMergedAccountKeys.push(makeRefKey(tenantId, 'account', id, 'archived_at', id));
      }
    }

    const archivedContactSet = new Set<string>();
    const restoredMergedContactKeys: string[] = [];
    if (mergedContacts.length > 0) {
      const rows = (await q(
        'select id, archived_at from rock.contact where tenant_id = $1 and id = any($2::uuid[])',
        [tenantId, mergedContacts],
      )).rows;
      for (const r of rows) {
        const id = String(r.id).toLowerCase();
        if (r.archived_at !== null) archivedContactSet.add(id);
        else restoredMergedContactKeys.push(makeRefKey(tenantId, 'contact', id, 'archived_at', id));
      }
    }

    const archivedAccounts = [...archivedAccountSet].sort();
    const archivedContacts = [...archivedContactSet].sort();

    const orphanRefKeys: string[] = [];
    const orphanByTable: Record<string, number> = {};
    const addOrphan = (table: string, recordId: string, column: string, targetId: string) => {
      orphanRefKeys.push(makeRefKey(tenantId, table, recordId.toLowerCase(), column, targetId.toLowerCase()));
      orphanByTable[table] = (orphanByTable[table] ?? 0) + 1;
    };

    const normalParentRefKeys: string[] = [];
    const restoredParentRefAnomalyKeys: string[] = [];

    if (archivedAccounts.length > 0) {
      for (const [table, sql, column] of [
        ['deal', 'select id, account_id as target_id from rock.deal where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['contact', 'select id, account_id as target_id from rock.contact where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['lead', 'select id, converted_account_id as target_id from rock.lead where tenant_id = $1 and converted_account_id = any($2::uuid[])', 'converted_account_id'],
        ['contract', 'select id, account_id as target_id from rock.contract where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['installed_asset', 'select id, account_id as target_id from rock.installed_asset where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['case', 'select id, account_id as target_id from rock."case" where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['task', 'select id, account_id as target_id from rock.task where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['note_document', 'select id, account_id as target_id from rock.note_document where tenant_id = $1 and account_id = any($2::uuid[])', 'account_id'],
        ['attachment', "select id, object_id as target_id from rock.attachment where tenant_id = $1 and object_type = 'account' and object_id = any($2::uuid[])", 'object_id'],
      ] as const) {
        const rows = (await q(sql, [tenantId, archivedAccounts])).rows;
        for (const r of rows) addOrphan(table, String(r.id), column, String(r.target_id));
      }

      // Custom object lookup_account fields (include archived records and inactive field definitions)
      const lookupFields = (await q(
        `select object_def_id, key from rock.custom_object_field
          where tenant_id = $1 and type = 'lookup_account'`,
        [tenantId],
      )).rows;
      if (lookupFields.length > 0) {
        const fieldsByObj = new Map<string, string[]>();
        for (const f of lookupFields) {
          const objId = String(f.object_def_id);
          const list = fieldsByObj.get(objId) ?? [];
          list.push(String(f.key));
          fieldsByObj.set(objId, list);
        }
        const objIds = [...fieldsByObj.keys()];
        const records = (await q(
          `select id, object_def_id, values from rock.custom_object_record
            where tenant_id = $1 and object_def_id = any($2::uuid[])`,
          [tenantId, objIds],
        )).rows;
        for (const rec of records) {
          const vals = rec.values && typeof rec.values === 'object' && !Array.isArray(rec.values)
            ? (rec.values as Record<string, unknown>)
            : null;
          if (!vals) continue;
          const keys = fieldsByObj.get(String(rec.object_def_id)) ?? [];
          for (const key of keys) {
            const rawTarget = vals[key];
            if (typeof rawTarget === 'string' && isUuid(rawTarget)) {
              const target = rawTarget.toLowerCase();
              if (archivedAccountSet.has(target)) {
                addOrphan('custom_object_record', String(rec.id), `values.${key}`, target);
              }
            }
          }
        }
      }
    }

    // Account parent_account_id classification:
    // - Co-merged archived parent remaining: source AND parent are in the SAME account.merge audit mergedIds AND both are still archived.
    // - Restored anomaly: either source or parent is in mergedAccounts, and at least one side is active (not archived).
    // - Otherwise, if parent is in archivedAccountSet -> orphan.
    if (mergedAccounts.length > 0) {
      const parentRows = (await q(
        `select id, parent_account_id, archived_at,
                (select archived_at from rock.account p where p.tenant_id = a.tenant_id and p.id = a.parent_account_id) as parent_archived_at
           from rock.account a
          where a.tenant_id = $1 and a.parent_account_id is not null
            and (a.parent_account_id = any($2::uuid[]) or a.id = any($2::uuid[]))`,
        [tenantId, mergedAccounts],
      )).rows;
      for (const r of parentRows) {
        const srcId = String(r.id).toLowerCase();
        const parentId = String(r.parent_account_id).toLowerCase();
        const srcArchived = r.archived_at !== null;
        const parentArchived = r.parent_archived_at !== null;
        const srcMerged = mergedAccountSet.has(srcId);
        const parentMerged = mergedAccountSet.has(parentId);
        const sameMergeGroup = accountMergeGroups.some((g) => g.has(srcId) && g.has(parentId));

        if (sameMergeGroup && srcArchived && parentArchived) {
          normalParentRefKeys.push(makeRefKey(tenantId, 'account', srcId, 'parent_account_id', parentId));
        } else if ((srcMerged && !srcArchived && parentMerged) || (parentMerged && !parentArchived && srcMerged) || (srcMerged && !srcArchived && archivedAccountSet.has(parentId))) {
          restoredParentRefAnomalyKeys.push(makeRefKey(tenantId, 'account', srcId, 'parent_account_id', parentId));
        } else if (archivedAccountSet.has(parentId)) {
          addOrphan('account', srcId, 'parent_account_id', parentId);
        }
      }
    }

    if (archivedContacts.length > 0) {
      for (const [table, sql, column] of [
        ['deal', 'select id, primary_contact_id as target_id from rock.deal where tenant_id = $1 and primary_contact_id = any($2::uuid[])', 'primary_contact_id'],
        ['lead', 'select id, converted_contact_id as target_id from rock.lead where tenant_id = $1 and converted_contact_id = any($2::uuid[])', 'converted_contact_id'],
        ['case', 'select id, contact_id as target_id from rock."case" where tenant_id = $1 and contact_id = any($2::uuid[])', 'contact_id'],
        ['task', 'select id, contact_id as target_id from rock.task where tenant_id = $1 and contact_id = any($2::uuid[])', 'contact_id'],
        ['deal_contact_role', 'select id, contact_id as target_id from rock.deal_contact_role where tenant_id = $1 and contact_id = any($2::uuid[])', 'contact_id'],
        ['attachment', "select id, object_id as target_id from rock.attachment where tenant_id = $1 and object_type = 'contact' and object_id = any($2::uuid[])", 'object_id'],
      ] as const) {
        const rows = (await q(sql, [tenantId, archivedContacts])).rows;
        for (const r of rows) addOrphan(table, String(r.id), column, String(r.target_id));
      }
      const hasReportsToCol = Boolean((await q(
        "select 1 from information_schema.columns where table_schema = 'rock' and table_name = 'contact' and column_name = 'reports_to_contact_id'",
      )).rowCount);
      if (hasReportsToCol) {
        const rRows = (await q(
          'select id, reports_to_contact_id as target_id from rock.contact where tenant_id = $1 and reports_to_contact_id = any($2::uuid[])',
          [tenantId, archivedContacts],
        )).rows;
        for (const r of rRows) addOrphan('contact', String(r.id), 'reports_to_contact_id', String(r.target_id));
      }
    }

    orphanRefKeys.sort();
    normalParentRefKeys.sort();
    restoredMergedAccountKeys.sort();
    restoredMergedContactKeys.sort();
    restoredParentRefAnomalyKeys.sort();

    return {
      counts: {
        tenantId,
        orphanRefs: orphanByTable,
        orphanTotal: orphanRefKeys.length,
        normalParentRefs: normalParentRefKeys.length,
        restoredMergedAccounts: restoredMergedAccountKeys.length,
        restoredMergedContacts: restoredMergedContactKeys.length,
        restoredParentRefAnomalies: restoredParentRefAnomalyKeys.length,
        uncheckableAudits,
        uncheckableEntries,
      },
      orphanRefKeys,
      normalParentRefKeys,
      restoredMergedAccountKeys,
      restoredMergedContactKeys,
      restoredParentRefAnomalyKeys,
    };
  }));
}

export async function inspectMergeOrphans(
  db: Db,
  configured: { host: string; port: number; database: string },
  options: { tenantIdsOverride?: string[]; failTenantIds?: Set<string> } = {},
): Promise<OrphanSnapshot> {
  const inspectedAt = new Date().toISOString();
  let dbIdentity: DbIdentity | null = null;
  let tenants: string[] = [];

  try {
    const meta = await db.read(async (q) => {
      const idRow = (await q(
        `select current_database() as db,
                (select oid::text from pg_database where datname = current_database()) as oid,
                host(inet_server_addr()) as addr,
                inet_server_port() as port`,
      )).rows[0];
      const tenantRows = (await q('select id from rock.tenant order by id')).rows;
      return { idRow, tenantRows };
    });
    dbIdentity = {
      database: String(meta.idRow.db),
      oid: String(meta.idRow.oid),
      serverAddr: meta.idRow.addr === null || meta.idRow.addr === undefined ? null : String(meta.idRow.addr),
      serverPort: meta.idRow.port === null || meta.idRow.port === undefined ? null : Number(meta.idRow.port),
    };
    tenants = options.tenantIdsOverride
      ? [...options.tenantIdsOverride].map((t) => t.toLowerCase()).sort()
      : meta.tenantRows.map((r: any) => String(r.id).toLowerCase()).sort();
  } catch (e) {
    return {
      schemaVersion: 1,
      inspectedAt,
      verified: false,
      status: 'unverified',
      connection: { configured, db: dbIdentity },
      listedTenantCount: 0,
      inspectedTenantCount: 0,
      tenants: [],
      failedTenants: [{ tenantId: '*', reason: e instanceof Error ? e.message : 'db_meta_failed' }],
      orphanRefKeys: [],
      normalParentRefKeys: [],
      restoredMergedAccountKeys: [],
      restoredMergedContactKeys: [],
      restoredParentRefAnomalyKeys: [],
      perTenant: [],
    };
  }

  const orphanRefKeys: string[] = [];
  const normalParentRefKeys: string[] = [];
  const restoredMergedAccountKeys: string[] = [];
  const restoredMergedContactKeys: string[] = [];
  const restoredParentRefAnomalyKeys: string[] = [];
  const perTenant: TenantCounts[] = [];
  const failedTenants: Array<{ tenantId: string; reason: string }> = [];

  for (const tenantId of tenants) {
    try {
      if (options.failTenantIds?.has(tenantId)) throw new Error('injected_tenant_failure');
      const res = await inspectOneTenant(db, tenantId);
      perTenant.push(res.counts);
      orphanRefKeys.push(...res.orphanRefKeys);
      normalParentRefKeys.push(...res.normalParentRefKeys);
      restoredMergedAccountKeys.push(...res.restoredMergedAccountKeys);
      restoredMergedContactKeys.push(...res.restoredMergedContactKeys);
      restoredParentRefAnomalyKeys.push(...res.restoredParentRefAnomalyKeys);
    } catch (e) {
      failedTenants.push({ tenantId, reason: e instanceof Error ? e.message : 'tenant_inspection_failed' });
    }
  }

  const configuredValid = isConfiguredConnection(configured);
  const dbNameMatches = Boolean(configuredValid && dbIdentity && configured.database === dbIdentity.database);
  const uncheckableAuditTotal = perTenant.reduce((s, t) => s + t.uncheckableAudits, 0);
  const uncheckableEntryTotal = perTenant.reduce((s, t) => s + t.uncheckableEntries, 0);
  const verified = configuredValid
    && dbNameMatches
    && failedTenants.length === 0
    && perTenant.length === tenants.length
    && uncheckableAuditTotal === 0
    && uncheckableEntryTotal === 0;
  return {
    schemaVersion: 1,
    inspectedAt,
    verified,
    status: verified ? 'verified' : 'unverified',
    connection: { configured, db: dbIdentity },
    listedTenantCount: tenants.length,
    inspectedTenantCount: perTenant.length,
    tenants,
    failedTenants,
    orphanRefKeys: orphanRefKeys.sort(),
    normalParentRefKeys: normalParentRefKeys.sort(),
    restoredMergedAccountKeys: restoredMergedAccountKeys.sort(),
    restoredMergedContactKeys: restoredMergedContactKeys.sort(),
    restoredParentRefAnomalyKeys: restoredParentRefAnomalyKeys.sort(),
    perTenant,
  };
}

export function buildPublicReport(snapshot: OrphanSnapshot, comparison?: PublicComparisonReport): PublicInspectReport {
  const orphanByTable: Record<string, number> = {};
  let orphanTotal = 0;
  let normalParentRefs = 0;
  let restoredMergedAccounts = 0;
  let restoredMergedContacts = 0;
  let restoredParentRefAnomalies = 0;
  let uncheckableAudits = 0;
  let uncheckableEntries = 0;
  for (const t of snapshot.perTenant) {
    orphanTotal += t.orphanTotal;
    normalParentRefs += t.normalParentRefs;
    restoredMergedAccounts += t.restoredMergedAccounts;
    restoredMergedContacts += t.restoredMergedContacts;
    restoredParentRefAnomalies += t.restoredParentRefAnomalies;
    uncheckableAudits += t.uncheckableAudits;
    uncheckableEntries += t.uncheckableEntries;
    for (const [k, v] of Object.entries(t.orphanRefs)) orphanByTable[k] = (orphanByTable[k] ?? 0) + v;
  }
  const configuredValid = isConfiguredConnection(snapshot.connection.configured);
  const dbNameMatches = Boolean(
    configuredValid
    && snapshot.connection.db !== null
    && snapshot.connection.configured.database === snapshot.connection.db.database,
  );
  const reasons: string[] = [];
  if (snapshot.failedTenants.length > 0) {
    reasons.push(snapshot.failedTenants.some((f) => f.tenantId === '*') ? 'db_meta_failed' : 'tenant_inspection_failed');
  }
  if (!configuredValid || (snapshot.connection.db !== null && !dbNameMatches)) {
    reasons.push('connection_mismatch');
  }
  if (snapshot.inspectedTenantCount !== snapshot.listedTenantCount) reasons.push('tenant_inspection_incomplete');
  if (uncheckableAudits > 0 || uncheckableEntries > 0) reasons.push('uncheckable_audit_entries');
  if (comparison && !comparison.verified) reasons.push(...comparison.reasons);

  const verified = snapshot.verified
    && configuredValid
    && dbNameMatches
    && uncheckableAudits === 0
    && uncheckableEntries === 0
    && (comparison ? comparison.verified : true);
  const publicComparison: PublicComparisonReport | undefined = comparison
    ? {
      verified: Boolean(comparison.verified),
      status: comparison.verified ? 'verified' : 'unverified',
      reasons: [...new Set(comparison.reasons.filter((r) => ALLOWED_REASON_CODES.has(r)))],
      baselineInspectedAt: comparison.baselineInspectedAt && isCanonicalIsoUtc(comparison.baselineInspectedAt) ? comparison.baselineInspectedAt : null,
      currentInspectedAt: isCanonicalIsoUtc(comparison.currentInspectedAt) ? comparison.currentInspectedAt : snapshot.inspectedAt,
      connectionMatch: Boolean(comparison.connectionMatch),
      tenantScopeMatch: Boolean(comparison.tenantScopeMatch),
      addedTenantCount: isNonNegInt(comparison.addedTenantCount) ? comparison.addedTenantCount : null,
      missingTenantCount: isNonNegInt(comparison.missingTenantCount) ? comparison.missingTenantCount : null,
      existingCount: isNonNegInt(comparison.existingCount) ? comparison.existingCount : null,
      newCount: isNonNegInt(comparison.newCount) ? comparison.newCount : null,
      resolvedCount: isNonNegInt(comparison.resolvedCount) ? comparison.resolvedCount : null,
    }
    : undefined;

  return {
    verified,
    status: verified ? 'verified' : 'unverified',
    reasons: [...new Set(reasons.filter((r) => ALLOWED_REASON_CODES.has(r)))],
    inspectedAt: snapshot.inspectedAt,
    listedTenantCount: snapshot.listedTenantCount,
    inspectedTenantCount: snapshot.inspectedTenantCount,
    failedTenantCount: snapshot.failedTenants.length,
    totals: {
      orphanTotal,
      orphanByTable,
      normalParentRefs,
      restoredMergedAccounts,
      restoredMergedContacts,
      restoredParentRefAnomalies,
      uncheckableAudits,
      uncheckableEntries,
    },
    ...(publicComparison ? { comparison: publicComparison } : {}),
  };
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const dir = dirname(abs);
  const parentCanonical = existsSync(dir) ? realpathSync(dir) : dir;
  return resolve(parentCanonical, basename(abs));
}

function isSameFileTarget(a: string, b: string): boolean {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  if (existsSync(a) && existsSync(b)) {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
  }
  return false;
}

function parseArgs(args: string[]): { writeSnapshot?: string; compareWith?: string } {
  let writeSnapshot: string | undefined;
  let compareWith: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => {
      const val = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (val === undefined || val.trim() === '') throw new Error(`${key} の値を指定してください。`);
      if (eq < 0 && (val === '--' || val.startsWith('--'))) throw new Error(`${key} の値を指定してください。`);
      return val;
    };
    if (key === '--write-snapshot') writeSnapshot = read();
    else if (key === '--compare-with') compareWith = read();
    else throw new Error(`不明な引数です: ${a}`);
  }
  return { writeSnapshot, compareWith };
}

function writeSnapshotAtomically(targetPath: string, snapshot: OrphanSnapshot): void {
  const abs = resolve(targetPath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = resolve(dir, `.merge-orphan-snapshot.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, abs);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    throw e;
  }
}

export async function runMergeOrphanInspectCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<PublicInspectReport> {
  const { writeSnapshot, compareWith } = parseArgs(args);
  const writePath = writeSnapshot !== undefined ? resolve(writeSnapshot) : undefined;
  const comparePath = compareWith !== undefined ? resolve(compareWith) : undefined;
  if (writePath && comparePath && isSameFileTarget(writePath, comparePath)) {
    throw new Error('--write-snapshot と --compare-with に同じパスは指定できません。');
  }

  let baselineParsed: unknown;
  let baselineReadError = false;
  if (comparePath) {
    try {
      baselineParsed = JSON.parse(readFileSync(comparePath, 'utf8'));
    } catch {
      baselineReadError = true;
    }
  }

  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください。');
  const cfg = resolveAppDbConfig(dbName, env);
  const db = openAppDb(dbName, env);
  try {
    const snapshot = await inspectMergeOrphans(db, { host: cfg.host, port: cfg.port, database: cfg.database });
    if (writePath) {
      writeSnapshotAtomically(writePath, snapshot);
    }
    const comparison = comparePath
      ? (baselineReadError
        ? compareSnapshots(null, snapshot)
        : compareSnapshots(baselineParsed, snapshot))
      : undefined;
    return buildPublicReport(snapshot, comparison);
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    const report = await runMergeOrphanInspectCli();
    console.log(JSON.stringify(report, null, 2));
    if (!report.verified) process.exitCode = 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
