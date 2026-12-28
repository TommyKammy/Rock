export interface WaiverEntry {
  advisoryId: string;
  package: string;
  severity: 'critical' | 'high';
  foundOn: string;
  expiresOn: string;
  reason: string;
}

export interface WaiverPolicy {
  criticalMaxDays: number;
  highMaxDays: number;
}

export interface WaiverConfig {
  policy?: Partial<WaiverPolicy>;
  waivers: WaiverEntry[];
}

export interface WaiverValidationResult {
  ok: boolean;
  policy: WaiverPolicy;
  activeWaivers: WaiverEntry[];
  expiredWaivers: WaiverEntry[];
  errors: string[];
}

export interface VendorCheckResult {
  ok: boolean;
  checkedTarballs: number;
  checkedChecksums: number;
  errors: string[];
}

export interface AuditFindingItem {
  advisoryId: string;
  package: string;
  severity: 'critical' | 'high';
  title: string;
  paths: string[];
}

export interface AuditEvaluationResult {
  ok: boolean;
  counts: { critical: number; high: number; moderate: number; low: number };
  uncovered: AuditFindingItem[];
  waived: Array<AuditFindingItem & { expiresOn: string; reason: string }>;
  expiredWaivers: WaiverEntry[];
  errors: string[];
}

export interface LicenseException {
  name: string;
  license: string;
  reason: string;
}

export interface LicensePolicyConfig {
  allowed: string[];
  exceptions?: LicenseException[];
}

export interface LicenseEvaluationResult {
  ok: boolean;
  totalPackages: number;
  exceptionsUsed: number;
  errors: string[];
}

export function todayIsoUtc(): string;
export function validateWaivers(waiverConfig: unknown, todayIso?: string): WaiverValidationResult;
export function inspectVendorArtifacts(repoRoot: string): VendorCheckResult;
export function evaluateAudit(args: {
  auditReport: unknown;
  waiverConfig: unknown;
  todayIso?: string;
  vendorCheck?: VendorCheckResult;
}): AuditEvaluationResult;
export function isLicenseAllowed(expr: string, allowedList: string[]): boolean;
export function evaluateLicenses(licenseMap: unknown, policyConfig: unknown): LicenseEvaluationResult;
