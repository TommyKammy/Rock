// Read-only inspection CLI for anonymized contacts with re-entered fields or leftover deal_contact_role notes/primary flags.
// Scans one tenant (--tenant-id) or every tenant (--all-tenants), each in its own transaction with rock.tenant_id verified.
// Never mutates data, never outputs contact PII or role note text, and produces a deterministic SHA-256 fingerprint.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DbCore, type Q, openAppDb, resolveAppDbConfig, runWithTenant } from '@rock/db';
import { isUuid } from './validation.ts';

export const ANONYMIZED_NAME = '匿名化済み担当者';

export type ConfiguredConnection = { host: string; port: number; database: string };
export type DbIdentity = {
  database: string;
  oid: string;
  serverAddr: string | null;
  serverPort: number | null;
};

export type DirtyContactItem = {
  id: string;
  version: number;
  kinds: string[];
};

export type DirtyRoleItem = {
  id: string;
  dealId: string;
  contactId: string;
  updatedAtUs: string;
  kinds: string[];
};

export type DirtySubordinateItem = {
  id: string;
  version: number;
  reportsToContactId: string;
};

export type TenantAnonymizeInspection = {
  tenantId: string;
  counts: {
    contacts: number;
    contactReinputs: number;
    roleNotes: number;
    rolePrimaries: number;
    dirtyRoles: number;
    dirtyDeals: number;
    dirtySubordinates: number;
  };
  contacts: DirtyContactItem[];
  roles: DirtyRoleItem[];
  subordinates: DirtySubordinateItem[];
  fingerprint: string;
};

export type AnonymizeInspectReport = {
  verified: boolean;
  status: 'verified' | 'unverified';
  reasons: string[];
  inspectedAt: string;
  connection: { configured: ConfiguredConnection; db: DbIdentity | null };
  listedTenantCount: number;
  inspectedTenantCount: number;
  failedTenantCount: number;
  failedTenants: Array<{ tenantId: string; reason: string }>;
  totals: {
    contacts: number;
    contactReinputs: number;
    roleNotes: number;
    rolePrimaries: number;
    dirtyRoles: number;
    dirtyDeals: number;
    dirtySubordinates: number;
  };
  tenants: TenantAnonymizeInspection[];
};

/** Checks whether rock.contact.reports_to_contact_id exists (migration 056+) so pre-056 DBs remain inspectable/remediable. */
export async function hasReportsToColumnInTx(q: Q): Promise<boolean> {
  const row = (await q(
    `select 1 as ok from information_schema.columns
      where table_schema = 'rock' and table_name = 'contact' and column_name = 'reports_to_contact_id'`,
  )).rows[0];
  return Boolean(row?.ok);
}

export async function readDbIdentityInTx(q: Q): Promise<DbIdentity> {
  const row = (await q(
    `select current_database() as db,
            (select oid::text from pg_database where datname = current_database()) as oid,
            host(inet_server_addr()) as addr,
            inet_server_port() as port`,
  )).rows[0];
  return {
    database: String(row.db),
    oid: String(row.oid),
    serverAddr: row.addr === null || row.addr === undefined ? null : String(row.addr),
    serverPort: row.port === null || row.port === undefined ? null : Number(row.port),
  };
}

export function sameDbIdentity(a: DbIdentity, b: DbIdentity): boolean {
  return a.database === b.database
    && a.oid === b.oid
    && a.serverAddr === b.serverAddr
    && a.serverPort === b.serverPort;
}

export class ConnectionOrTenantMismatchError extends Error {
  code: 'CONNECTION_MISMATCH' | 'TENANT_MISMATCH';
  constructor(code: 'CONNECTION_MISMATCH' | 'TENANT_MISMATCH', message: string) {
    super(message);
    this.code = code;
  }
}

export async function verifyTenantSettingInTx(q: Q, expectedTenantId: string): Promise<void> {
  const actual = String((await q("select current_setting('rock.tenant_id', true) as tid")).rows[0]?.tid ?? '').toLowerCase();
  if (actual !== expectedTenantId.toLowerCase()) {
    throw new ConnectionOrTenantMismatchError('TENANT_MISMATCH', 'tenant_context_mismatch');
  }
}

export function computeAnonymizeFingerprint(params: {
  configured: ConfiguredConnection;
  db: DbIdentity;
  tenantId: string;
  counts: TenantAnonymizeInspection['counts'];
  contacts: DirtyContactItem[];
  roles: DirtyRoleItem[];
  subordinates?: DirtySubordinateItem[];
  includeReportsTo?: boolean;
}): string {
  const basePayload: Record<string, unknown> = {
    schemaVersion: params.includeReportsTo ? 2 : 1,
    configured: {
      host: params.configured.host,
      port: params.configured.port,
      database: params.configured.database,
    },
    db: {
      database: params.db.database,
      oid: params.db.oid,
      serverAddr: params.db.serverAddr,
      serverPort: params.db.serverPort,
    },
    tenantId: params.tenantId.toLowerCase(),
    counts: params.includeReportsTo
      ? {
        contacts: params.counts.contacts,
        contactReinputs: params.counts.contactReinputs,
        roleNotes: params.counts.roleNotes,
        rolePrimaries: params.counts.rolePrimaries,
        dirtyRoles: params.counts.dirtyRoles,
        dirtyDeals: params.counts.dirtyDeals,
        dirtySubordinates: params.counts.dirtySubordinates,
      }
      : {
        contacts: params.counts.contacts,
        contactReinputs: params.counts.contactReinputs,
        roleNotes: params.counts.roleNotes,
        rolePrimaries: params.counts.rolePrimaries,
        dirtyRoles: params.counts.dirtyRoles,
        dirtyDeals: params.counts.dirtyDeals,
      },
    contacts: params.contacts.map((c) => ({ id: c.id, version: c.version, kinds: [...c.kinds].sort() })),
    roles: params.roles.map((r) => ({ id: r.id, dealId: r.dealId, contactId: r.contactId, updatedAtUs: r.updatedAtUs, kinds: [...r.kinds].sort() })),
  };
  if (params.includeReportsTo) {
    basePayload.subordinates = (params.subordinates ?? []).map((s) => ({
      id: s.id,
      version: s.version,
      reportsToContactId: s.reportsToContactId,
    }));
  }
  return createHash('sha256').update(JSON.stringify(basePayload), 'utf8').digest('hex');
}

/** Inspects one tenant inside an existing transaction (caller must have set rock.tenant_id). Never reads/returns PII text. */
export async function inspectTenantAnonymizedInTx(
  q: Q,
  tenantIdRaw: string,
  configured: ConfiguredConnection,
  expectedDbIdentity: DbIdentity,
): Promise<TenantAnonymizeInspection> {
  const tenantId = tenantIdRaw.toLowerCase();
  const txIdentity = await readDbIdentityInTx(q);
  if (txIdentity.database !== configured.database || !sameDbIdentity(txIdentity, expectedDbIdentity)) {
    throw new ConnectionOrTenantMismatchError('CONNECTION_MISMATCH', 'connection_identity_mismatch');
  }
  await verifyTenantSettingInTx(q, tenantId);
  const hasReportsTo = await hasReportsToColumnInTx(q);

  const reinputRows = hasReportsTo
    ? (await q(
      `select c.id, c.version,
              (c.name <> $2) as bad_name,
              (c.title <> '' or c.department <> '' or c.email <> '' or c.phone <> '' or c.mobile <> '') as bad_fields,
              (c.custom <> '{}'::jsonb) as bad_custom,
              (c.is_primary = true) as bad_primary,
              (c.reports_to_contact_id is not null) as bad_reports_to
         from rock.contact c
        where c.tenant_id = $1
          and c.anonymized_at is not null
          and (
            c.name <> $2
            or c.title <> ''
            or c.department <> ''
            or c.email <> ''
            or c.phone <> ''
            or c.mobile <> ''
            or c.custom <> '{}'::jsonb
            or c.is_primary = true
            or c.reports_to_contact_id is not null
          )
        order by c.id`,
      [tenantId, ANONYMIZED_NAME],
    )).rows
    : (await q(
      `select c.id, c.version,
              (c.name <> $2) as bad_name,
              (c.title <> '' or c.department <> '' or c.email <> '' or c.phone <> '' or c.mobile <> '') as bad_fields,
              (c.custom <> '{}'::jsonb) as bad_custom,
              (c.is_primary = true) as bad_primary,
              false as bad_reports_to
         from rock.contact c
        where c.tenant_id = $1
          and c.anonymized_at is not null
          and (
            c.name <> $2
            or c.title <> ''
            or c.department <> ''
            or c.email <> ''
            or c.phone <> ''
            or c.mobile <> ''
            or c.custom <> '{}'::jsonb
            or c.is_primary = true
          )
        order by c.id`,
      [tenantId, ANONYMIZED_NAME],
    )).rows;

  const subordinateRows = hasReportsTo
    ? (await q(
      `select sub.id, sub.version, sub.reports_to_contact_id
         from rock.contact sub
         join rock.contact mgr on mgr.id = sub.reports_to_contact_id and mgr.tenant_id = sub.tenant_id
        where sub.tenant_id = $1
          and mgr.anonymized_at is not null
        order by sub.id`,
      [tenantId],
    )).rows
    : [];

  const roleRows = (await q(
    `select r.id, r.deal_id, r.contact_id,
            to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_us,
            (r.note <> '') as has_note,
            (r.is_primary = true) as has_primary
       from rock.deal_contact_role r
       join rock.contact c on c.id = r.contact_id and c.tenant_id = r.tenant_id
      where r.tenant_id = $1
        and c.anonymized_at is not null
        and (r.note <> '' or r.is_primary = true)
      order by r.id`,
    [tenantId],
  )).rows;

  const contacts: DirtyContactItem[] = reinputRows.map((r) => {
    const kinds: string[] = [];
    if (r.bad_name || r.bad_fields || r.bad_custom) kinds.push('reinput');
    if (r.bad_primary) kinds.push('contact_primary');
    if (r.bad_reports_to) kinds.push('reports_to');
    return { id: String(r.id).toLowerCase(), version: Number(r.version), kinds: kinds.sort() };
  });

  const roles: DirtyRoleItem[] = roleRows.map((r) => {
    const kinds: string[] = [];
    if (r.has_note) kinds.push('role_note');
    if (r.has_primary) kinds.push('role_primary');
    return {
      id: String(r.id).toLowerCase(),
      dealId: String(r.deal_id).toLowerCase(),
      contactId: String(r.contact_id).toLowerCase(),
      updatedAtUs: String(r.updated_at_us),
      kinds: kinds.sort(),
    };
  });

  const subordinates: DirtySubordinateItem[] = subordinateRows.map((r) => ({
    id: String(r.id).toLowerCase(),
    version: Number(r.version),
    reportsToContactId: String(r.reports_to_contact_id).toLowerCase(),
  }));

  const affectedContactIds = new Set<string>();
  for (const c of contacts) affectedContactIds.add(c.id);
  for (const r of roles) affectedContactIds.add(r.contactId);
  for (const s of subordinates) affectedContactIds.add(s.reportsToContactId);
  const dirtyDeals = new Set(roles.map((r) => r.dealId)).size;
  const counts = {
    contacts: affectedContactIds.size,
    contactReinputs: contacts.length,
    roleNotes: roleRows.filter((r) => Boolean(r.has_note)).length,
    rolePrimaries: roleRows.filter((r) => Boolean(r.has_primary)).length,
    dirtyRoles: roles.length,
    dirtyDeals,
    dirtySubordinates: subordinates.length,
  };
  const fingerprint = computeAnonymizeFingerprint({
    configured,
    db: txIdentity,
    tenantId,
    counts,
    contacts,
    roles,
    subordinates,
    includeReportsTo: hasReportsTo,
  });
  return { tenantId, counts, contacts, roles, subordinates, fingerprint };
}

export async function inspectAnonymizedContacts(
  db: DbCore,
  configured: ConfiguredConnection,
  options: { tenantId?: string; allTenants?: boolean; failTenantIds?: Set<string> } = {},
): Promise<AnonymizeInspectReport> {
  const inspectedAt = new Date().toISOString();
  const reasons: string[] = [];
  let dbIdentity: DbIdentity | null = null;
  let tenantIds: string[] = [];

  try {
    const meta = await db.read(async (q) => {
      const id = await readDbIdentityInTx(q);
      const rows = options.tenantId
        ? (await q('select id from rock.tenant where id = $1', [options.tenantId.toLowerCase()])).rows
        : (await q('select id from rock.tenant order by id')).rows;
      return { id, rows };
    });
    dbIdentity = meta.id;
    if (options.tenantId) {
      if (meta.rows.length === 0) throw new Error('tenant_not_found');
      tenantIds = [options.tenantId.toLowerCase()];
    } else {
      tenantIds = meta.rows.map((r) => String(r.id).toLowerCase()).sort();
    }
  } catch (e) {
    return {
      verified: false,
      status: 'unverified',
      reasons: ['db_meta_failed'],
      inspectedAt,
      connection: { configured, db: dbIdentity },
      listedTenantCount: 0,
      inspectedTenantCount: 0,
      failedTenantCount: 1,
      failedTenants: [{ tenantId: options.tenantId?.toLowerCase() ?? '*', reason: e instanceof Error ? e.message : 'db_meta_failed' }],
      totals: { contacts: 0, contactReinputs: 0, roleNotes: 0, rolePrimaries: 0, dirtyRoles: 0, dirtyDeals: 0, dirtySubordinates: 0 },
      tenants: [],
    };
  }

  const connValid = configured.host.trim().length > 0
    && Number.isInteger(configured.port) && configured.port >= 1 && configured.port <= 65_535
    && configured.database.trim().length > 0
    && configured.database === dbIdentity.database;
  if (!connValid) reasons.push('connection_mismatch');

  const tenants: TenantAnonymizeInspection[] = [];
  const failedTenants: Array<{ tenantId: string; reason: string }> = [];
  for (const tenantId of tenantIds) {
    try {
      if (options.failTenantIds?.has(tenantId)) throw new Error('injected_tenant_failure');
      const res = await runWithTenant(tenantId, () => db.read((q) => inspectTenantAnonymizedInTx(q, tenantId, configured, dbIdentity!)));
      tenants.push(res);
    } catch (e) {
      failedTenants.push({ tenantId, reason: e instanceof Error ? e.message : 'tenant_inspection_failed' });
    }
  }
  if (failedTenants.length > 0) reasons.push('tenant_inspection_failed');
  if (tenants.length !== tenantIds.length) reasons.push('tenant_inspection_incomplete');

  const totals = {
    contacts: tenants.reduce((s, t) => s + t.counts.contacts, 0),
    contactReinputs: tenants.reduce((s, t) => s + t.counts.contactReinputs, 0),
    roleNotes: tenants.reduce((s, t) => s + t.counts.roleNotes, 0),
    rolePrimaries: tenants.reduce((s, t) => s + t.counts.rolePrimaries, 0),
    dirtyRoles: tenants.reduce((s, t) => s + t.counts.dirtyRoles, 0),
    dirtyDeals: tenants.reduce((s, t) => s + t.counts.dirtyDeals, 0),
    dirtySubordinates: tenants.reduce((s, t) => s + t.counts.dirtySubordinates, 0),
  };
  const verified = connValid && failedTenants.length === 0 && tenants.length === tenantIds.length;
  return {
    verified,
    status: verified ? 'verified' : 'unverified',
    reasons: [...new Set(reasons)],
    inspectedAt,
    connection: { configured, db: dbIdentity },
    listedTenantCount: tenantIds.length,
    inspectedTenantCount: tenants.length,
    failedTenantCount: failedTenants.length,
    failedTenants,
    totals,
    tenants,
  };
}

function parseInspectArgs(args: string[]): { tenantId?: string; allTenants?: boolean } {
  let tenantId: string | undefined;
  let allTenants = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a === '--all-tenants') { allTenants = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => {
      const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (!v || !v.trim() || (eq < 0 && v.startsWith('--'))) throw new Error(`${key} の値を指定してください。`);
      return v.trim();
    };
    if (key === '--tenant-id') {
      const val = read();
      if (!isUuid(val)) throw new Error('--tenant-id には有効な UUID を指定してください。');
      tenantId = val.toLowerCase();
    } else {
      throw new Error(`不明な引数です: ${a}`);
    }
  }
  if (tenantId && allTenants) throw new Error('--tenant-id と --all-tenants は同時に指定できません。');
  if (!tenantId && !allTenants) throw new Error('--tenant-id <uuid> または --all-tenants のいずれかを指定してください。');
  return { tenantId, allTenants };
}

export async function runContactAnonymizeInspectCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<AnonymizeInspectReport> {
  const opts = parseInspectArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください。');
  const cfg = resolveAppDbConfig(dbName, env);
  const db = openAppDb(dbName, env);
  try {
    return await inspectAnonymizedContacts(db, { host: cfg.host, port: cfg.port, database: cfg.database }, opts);
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    const report = await runContactAnonymizeInspectCli();
    console.log(JSON.stringify(report, null, 2));
    if (!report.verified) process.exitCode = 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && fileURLToPath(import.meta.url) === invoked) void main();
