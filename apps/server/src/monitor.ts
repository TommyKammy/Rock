// External monitoring & alerting engine for Rock (Issue #10).
// Runs independently of apps/server/src/main.ts so outages (service_down) still fire notifications
// even when Rock itself is stopped. Alert payloads are strictly sanitized: numeric metrics,
// environment label, fixed alert key/summary, and non-PII ownerRole slug only.
import { createHmac } from 'node:crypto';
import type dns from 'node:dns';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RedirectNotAllowedError, UnsafeProviderHostError, hostAllowlistedForUrl, safeRequest } from './ai-safe-http.ts';
import { isLoopbackHostname, isPrivateHostname } from './host-policy.ts';
import { isProduction } from './runtime-config.ts';

export type AlertKey = 'service_down' | 'error_spike' | 'webhook_backlog' | 'draflow_backlog' | 'outbox_backlog' | 'monitor_test';
export type AlertSeverity = 'critical' | 'warning' | 'info';

export type MonitorThresholds = {
  errorWindowSeconds: number;
  error5xxThreshold: number;
  webhookPendingThreshold: number;
  webhookStaleSeconds: number;
  webhookFailedThreshold: number;
  draflowOpenThreshold: number;
  draflowStaleSeconds: number;
  outboxPendingThreshold: number;
  outboxStaleSeconds: number;
  cooldownSeconds: number;
};

export const DEFAULT_MONITOR_THRESHOLDS: MonitorThresholds = {
  errorWindowSeconds: 300,
  error5xxThreshold: 5,
  webhookPendingThreshold: 10,
  webhookStaleSeconds: 300,
  webhookFailedThreshold: 1,
  draflowOpenThreshold: 1,
  draflowStaleSeconds: 300,
  outboxPendingThreshold: 20,
  outboxStaleSeconds: 300,
  cooldownSeconds: 900,
};

export type MonitorConfig = {
  targetUrl: string;
  monitorToken: string;
  alertWebhookUrl: string;
  alertSecret?: string;
  allowedHosts: string[];
  ownerRole: string;
  environment: string;
  thresholds: MonitorThresholds;
  timeoutMs?: number;
  /** Test seam only: override DNS lookup for safeRequest. */
  lookupImpl?: typeof dns.lookup;
};

export type MonitorSnapshot = {
  observedAt: string;
  windowSeconds: number;
  errors: { http5xx: number; serverErrors: number; deniedAuditWriteFailures: number };
  webhook: { pendingCount: number; processingCount: number; stalePendingCount: number; failedRecentCount: number; oldestPendingAgeSeconds: number };
  draflow: { pendingCount: number; unknownCount: number; conflictCount: number; staleOpenCount: number; oldestOpenAgeSeconds: number };
  outbox: { pendingCount: number; stalePendingCount: number; oldestPendingAgeSeconds: number };
};

export type MonitorProbeResult =
  | { healthy: true; snapshot: MonitorSnapshot }
  | { healthy: false; stage: 'healthz' | 'monitor'; status: number | null; reasonCode: string };

export type EvaluatedAlert = {
  alertKey: Exclude<AlertKey, 'monitor_test'>;
  severity: AlertSeverity;
  summary: string;
  metrics: Record<string, number>;
};

export type AlertPayload = {
  schemaVersion: 1;
  service: 'rock';
  environment: string;
  event: 'alert' | 'resolved' | 'test';
  severity: AlertSeverity;
  alertKey: AlertKey;
  summary: string;
  ownerRole: string;
  observedAt: string;
  metrics: Record<string, number>;
};

export type MonitorStateEntry = {
  active: boolean;
  lastSentAtMs: number;
  severity: AlertSeverity;
};

export type MonitorState = {
  alerts: Partial<Record<Exclude<AlertKey, 'monitor_test'>, MonitorStateEntry>>;
};

export function emptyMonitorState(): MonitorState {
  return { alerts: {} };
}

const OWNER_ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Ensures ownerRole is a strict lowercase role slug (no emails, URLs, spaces, or free-form PII text). */
export function sanitizeOwnerRole(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return 'ops-primary';
  if (!OWNER_ROLE_RE.test(value)) {
    throw new Error('ROCK_MONITOR_OWNER_ROLE must be a lowercase role slug (^[a-z0-9][a-z0-9_-]{0,47}$)');
  }
  return value;
}

export function monitorAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.ROCK_MONITOR_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** Validates an alert webhook URL or target base URL using the same private-host policy as Issue #9. */
export function validateAlertWebhookUrl(raw: unknown, allowedHosts: readonly string[] = []): string {
  if (typeof raw !== 'string') throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL is required');
  const value = raw.trim();
  if (!value || value.length > 2048) throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL must be 1-2048 chars');
  let u: URL;
  try { u = new URL(value); } catch { throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL is not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL must use https:// (or loopback http:// in non-production)');
  if (u.username || u.password) throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL must not contain credentials');
  if (!u.hostname) throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL must include a hostname');
  const allowLoopback = !isProduction() && isLoopbackHostname(u.hostname);
  if (u.protocol === 'http:' && !allowLoopback) throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL must use https:// (or loopback http:// in non-production)');
  if (isPrivateHostname(u.hostname) && !allowLoopback && !hostAllowlistedForUrl(u, allowedHosts)) {
    throw new Error('ROCK_MONITOR_ALERT_WEBHOOK_URL host is not permitted');
  }
  u.hash = '';
  return u.toString();
}

function sanitizeMetrics(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function sanitizeEnvironment(raw: string | undefined): string {
  const clean = (raw ?? 'unknown').trim().toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(clean) ? clean : 'unknown';
}

export function buildAlertPayload(input: {
  environment: string;
  event: 'alert' | 'resolved' | 'test';
  severity: AlertSeverity;
  alertKey: AlertKey;
  summary: string;
  ownerRole: string;
  observedAt: string;
  metrics: Record<string, number>;
}): AlertPayload {
  return {
    schemaVersion: 1,
    service: 'rock',
    environment: sanitizeEnvironment(input.environment),
    event: input.event,
    severity: input.severity,
    alertKey: input.alertKey,
    summary: input.summary.slice(0, 160),
    ownerRole: sanitizeOwnerRole(input.ownerRole),
    observedAt: input.observedAt,
    metrics: sanitizeMetrics(input.metrics),
  };
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`invalid monitor integer setting: ${raw}`);
  }
  return n;
}

export function loadMonitorConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MonitorConfig {
  const targetRaw = (env.ROCK_MONITOR_TARGET_URL ?? env.ROCK_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (!targetRaw) throw new Error('ROCK_MONITOR_TARGET_URL is required');
  const allowedHosts = monitorAllowedHosts(env);
  const targetUrl = validateAlertWebhookUrl(targetRaw, allowedHosts).replace(/\/+$/, '');
  const monitorToken = (env.ROCK_MONITOR_TOKEN ?? '').trim();
  if (monitorToken.length < 16) throw new Error('ROCK_MONITOR_TOKEN must be at least 16 characters');
  const alertWebhookUrl = validateAlertWebhookUrl(env.ROCK_MONITOR_ALERT_WEBHOOK_URL, allowedHosts);
  const alertSecret = env.ROCK_MONITOR_ALERT_SECRET?.trim() || undefined;
  const ownerRole = sanitizeOwnerRole(env.ROCK_MONITOR_OWNER_ROLE);
  const environment = sanitizeEnvironment(env.ROCK_ENV || env.NODE_ENV || 'production');
  const thresholds: MonitorThresholds = {
    errorWindowSeconds: parseIntEnv(env.ROCK_MONITOR_ERROR_WINDOW_SECONDS, DEFAULT_MONITOR_THRESHOLDS.errorWindowSeconds, 60, 3600),
    error5xxThreshold: parseIntEnv(env.ROCK_MONITOR_ERROR_5XX_THRESHOLD, DEFAULT_MONITOR_THRESHOLDS.error5xxThreshold, 1, 10000),
    webhookPendingThreshold: parseIntEnv(env.ROCK_MONITOR_WEBHOOK_PENDING_THRESHOLD, DEFAULT_MONITOR_THRESHOLDS.webhookPendingThreshold, 1, 100000),
    webhookStaleSeconds: parseIntEnv(env.ROCK_MONITOR_WEBHOOK_STALE_SECONDS, DEFAULT_MONITOR_THRESHOLDS.webhookStaleSeconds, 10, 86400),
    webhookFailedThreshold: parseIntEnv(env.ROCK_MONITOR_WEBHOOK_FAILED_THRESHOLD, DEFAULT_MONITOR_THRESHOLDS.webhookFailedThreshold, 1, 100000),
    draflowOpenThreshold: parseIntEnv(env.ROCK_MONITOR_DRAFLOW_OPEN_THRESHOLD, DEFAULT_MONITOR_THRESHOLDS.draflowOpenThreshold, 1, 100000),
    draflowStaleSeconds: parseIntEnv(env.ROCK_MONITOR_DRAFLOW_STALE_SECONDS, DEFAULT_MONITOR_THRESHOLDS.draflowStaleSeconds, 10, 86400),
    outboxPendingThreshold: parseIntEnv(env.ROCK_MONITOR_OUTBOX_PENDING_THRESHOLD, DEFAULT_MONITOR_THRESHOLDS.outboxPendingThreshold, 1, 100000),
    outboxStaleSeconds: parseIntEnv(env.ROCK_MONITOR_OUTBOX_STALE_SECONDS, DEFAULT_MONITOR_THRESHOLDS.outboxStaleSeconds, 10, 86400),
    cooldownSeconds: parseIntEnv(env.ROCK_MONITOR_COOLDOWN_SECONDS, DEFAULT_MONITOR_THRESHOLDS.cooldownSeconds, 0, 86400),
  };
  return { targetUrl, monitorToken, alertWebhookUrl, ...(alertSecret ? { alertSecret } : {}), allowedHosts, ownerRole, environment, thresholds };
}

function classifyProbeError(err: unknown): string {
  if (err instanceof UnsafeProviderHostError) return 'DESTINATION_BLOCKED';
  if (err instanceof RedirectNotAllowedError) return `REDIRECT_${err.status}`;
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'TIMEOUT';
  return 'UNREACHABLE';
}

/** Probes /api/healthz and /api/ops/monitor from outside the Rock process. */
export async function probeRockTarget(cfg: MonitorConfig): Promise<MonitorProbeResult> {
  const timeoutMs = cfg.timeoutMs ?? 5000;
  const base = cfg.targetUrl.replace(/\/+$/, '');
  const policy = { allowedHosts: cfg.allowedHosts, allowExplicitLoopback: !isProduction(), rejectRedirects: true };
  try {
    const h = await safeRequest(`${base}/api/healthz`, {
      method: 'GET', timeoutMs, maxBytes: 16 * 1024, policy,
      ...(cfg.lookupImpl ? { lookupImpl: cfg.lookupImpl } : {}),
    });
    if (h.status < 200 || h.status >= 300) {
      return { healthy: false, stage: 'healthz', status: h.status, reasonCode: `HTTP_${h.status}` };
    }
  } catch (e) {
    return { healthy: false, stage: 'healthz', status: null, reasonCode: classifyProbeError(e) };
  }

  const q = new URLSearchParams({
    windowSeconds: String(cfg.thresholds.errorWindowSeconds),
    webhookStaleSeconds: String(cfg.thresholds.webhookStaleSeconds),
    draflowStaleSeconds: String(cfg.thresholds.draflowStaleSeconds),
    outboxStaleSeconds: String(cfg.thresholds.outboxStaleSeconds),
  });
  try {
    const m = await safeRequest(`${base}/api/ops/monitor?${q.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${cfg.monitorToken}`, accept: 'application/json' },
      timeoutMs,
      maxBytes: 64 * 1024,
      policy,
      ...(cfg.lookupImpl ? { lookupImpl: cfg.lookupImpl } : {}),
    });
    if (m.status < 200 || m.status >= 300) {
      return { healthy: false, stage: 'monitor', status: m.status, reasonCode: `HTTP_${m.status}` };
    }
function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isFinite(v) && v >= 0;
}

function isValidMonitorSnapshot(raw: unknown): raw is MonitorSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const s = raw as Record<string, unknown>;
  if (s.ok !== true || typeof s.observedAt !== 'string' || !isNonNegativeInt(s.windowSeconds) || s.windowSeconds < 1) return false;
  const errors = s.errors as Record<string, unknown> | undefined;
  const webhook = s.webhook as Record<string, unknown> | undefined;
  const draflow = s.draflow as Record<string, unknown> | undefined;
  const outbox = s.outbox as Record<string, unknown> | undefined;
  if (!errors || !webhook || !draflow || !outbox) return false;
  return (
    isNonNegativeInt(errors.http5xx) &&
    isNonNegativeInt(errors.serverErrors) &&
    isNonNegativeInt(errors.deniedAuditWriteFailures) &&
    isNonNegativeInt(webhook.pendingCount) &&
    isNonNegativeInt(webhook.processingCount) &&
    isNonNegativeInt(webhook.stalePendingCount) &&
    isNonNegativeInt(webhook.failedRecentCount) &&
    isNonNegativeInt(webhook.oldestPendingAgeSeconds) &&
    isNonNegativeInt(draflow.pendingCount) &&
    isNonNegativeInt(draflow.unknownCount) &&
    isNonNegativeInt(draflow.conflictCount) &&
    isNonNegativeInt(draflow.staleOpenCount) &&
    isNonNegativeInt(draflow.oldestOpenAgeSeconds) &&
    isNonNegativeInt(outbox.pendingCount) &&
    isNonNegativeInt(outbox.stalePendingCount) &&
    isNonNegativeInt(outbox.oldestPendingAgeSeconds)
  );
}

    const parsed: unknown = JSON.parse(m.body);
    if (!isValidMonitorSnapshot(parsed)) {
      return { healthy: false, stage: 'monitor', status: m.status, reasonCode: 'INVALID_PAYLOAD' };
    }
    return { healthy: true, snapshot: parsed };
  } catch (e) {
    return { healthy: false, stage: 'monitor', status: null, reasonCode: classifyProbeError(e) };
  }
}

export function evaluateMonitorProbe(probe: MonitorProbeResult, thresholds: MonitorThresholds): EvaluatedAlert[] {
  if (!probe.healthy) {
    return [{
      alertKey: 'service_down',
      severity: 'critical',
      summary: probe.stage === 'healthz'
        ? `Rock health check failed (${probe.reasonCode})`
        : `Rock monitor endpoint unavailable (${probe.reasonCode})`,
      metrics: {
        stageCode: probe.stage === 'healthz' ? 1 : 2,
        ...(probe.status !== null ? { httpStatus: probe.status } : {}),
      },
    }];
  }
  const s = probe.snapshot;
  const alerts: EvaluatedAlert[] = [];
  if (s.errors.http5xx >= thresholds.error5xxThreshold || s.errors.deniedAuditWriteFailures > 0) {
    alerts.push({
      alertKey: 'error_spike',
      severity: s.errors.deniedAuditWriteFailures > 0 ? 'critical' : 'warning',
      summary: s.errors.deniedAuditWriteFailures > 0
        ? 'Audit write failures detected'
        : `HTTP 5xx errors exceeded threshold (${s.errors.http5xx}/${thresholds.error5xxThreshold})`,
      metrics: {
        windowSeconds: s.windowSeconds,
        http5xx: s.errors.http5xx,
        serverErrors: s.errors.serverErrors,
        deniedAuditWriteFailures: s.errors.deniedAuditWriteFailures,
      },
    });
  }
  if (
    s.webhook.stalePendingCount > 0 ||
    (s.webhook.pendingCount + s.webhook.processingCount) >= thresholds.webhookPendingThreshold ||
    s.webhook.failedRecentCount >= thresholds.webhookFailedThreshold
  ) {
    alerts.push({
      alertKey: 'webhook_backlog',
      severity: s.webhook.failedRecentCount >= thresholds.webhookFailedThreshold ? 'warning' : 'warning',
      summary: 'Webhook delivery backlog or recent failures detected',
      metrics: {
        pendingCount: s.webhook.pendingCount,
        processingCount: s.webhook.processingCount,
        stalePendingCount: s.webhook.stalePendingCount,
        failedRecentCount: s.webhook.failedRecentCount,
        oldestPendingAgeSeconds: s.webhook.oldestPendingAgeSeconds,
      },
    });
  }
  const draflowOpen = s.draflow.pendingCount + s.draflow.unknownCount;
  if (
    s.draflow.conflictCount > 0 ||
    s.draflow.unknownCount > 0 ||
    s.draflow.staleOpenCount > 0 ||
    draflowOpen >= thresholds.draflowOpenThreshold
  ) {
    alerts.push({
      alertKey: 'draflow_backlog',
      severity: s.draflow.conflictCount > 0 ? 'critical' : 'warning',
      summary: s.draflow.conflictCount > 0
        ? 'Draflow decision conflict requires operator review'
        : 'Draflow approval delivery backlog or unknown state detected',
      metrics: {
        pendingCount: s.draflow.pendingCount,
        unknownCount: s.draflow.unknownCount,
        conflictCount: s.draflow.conflictCount,
        staleOpenCount: s.draflow.staleOpenCount,
        oldestOpenAgeSeconds: s.draflow.oldestOpenAgeSeconds,
      },
    });
  }
  if (s.outbox.stalePendingCount > 0 || s.outbox.pendingCount >= thresholds.outboxPendingThreshold) {
    alerts.push({
      alertKey: 'outbox_backlog',
      severity: 'warning',
      summary: 'Internal outbox event backlog detected',
      metrics: {
        pendingCount: s.outbox.pendingCount,
        stalePendingCount: s.outbox.stalePendingCount,
        oldestPendingAgeSeconds: s.outbox.oldestPendingAgeSeconds,
      },
    });
  }
  return alerts;
}

function signAlert(secret: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

export async function sendAlertNotification(cfg: MonitorConfig, payload: AlertPayload): Promise<{ ok: boolean; status?: number; errorCode?: string }> {
  let url: string;
  try { url = validateAlertWebhookUrl(cfg.alertWebhookUrl, cfg.allowedHosts); }
  catch { return { ok: false, errorCode: 'DESTINATION_BLOCKED' }; }
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    'user-agent': 'Rock-Monitor/1.0',
    'x-rock-monitor-event': payload.event,
    'x-rock-monitor-key': payload.alertKey,
    ...(cfg.alertSecret ? { 'x-rock-monitor-signature': signAlert(cfg.alertSecret, body) } : {}),
  };
  try {
    const res = await safeRequest(url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: cfg.timeoutMs ?? 5000,
      maxBytes: 64 * 1024,
      policy: { allowedHosts: cfg.allowedHosts, allowExplicitLoopback: !isProduction(), rejectRedirects: true },
      ...(cfg.lookupImpl ? { lookupImpl: cfg.lookupImpl } : {}),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    return { ok: false, status: res.status, errorCode: `HTTP_${res.status}` };
  } catch (e) {
    return { ok: false, errorCode: classifyProbeError(e) };
  }
}

export async function runMonitorCheck(cfg: MonitorConfig, prevState: MonitorState, nowMs = Date.now()): Promise<{
  ok: boolean;
  probe: MonitorProbeResult;
  activeAlerts: EvaluatedAlert[];
  sent: Array<{ event: 'alert' | 'resolved'; alertKey: AlertKey; severity: AlertSeverity }>;
  failedDeliveries: Array<{ event: 'alert' | 'resolved'; alertKey: AlertKey; errorCode: string }>;
  state: MonitorState;
}> {
  const probe = await probeRockTarget(cfg);
  const activeAlerts = evaluateMonitorProbe(probe, cfg.thresholds);
  const observedAt = new Date(nowMs).toISOString();
  const nextState: MonitorState = { alerts: { ...prevState.alerts } };
  const activeMap = new Map(activeAlerts.map((a) => [a.alertKey, a]));
  const cooldownMs = cfg.thresholds.cooldownSeconds * 1000;
  const sent: Array<{ event: 'alert' | 'resolved'; alertKey: AlertKey; severity: AlertSeverity }> = [];
  const failedDeliveries: Array<{ event: 'alert' | 'resolved'; alertKey: AlertKey; errorCode: string }> = [];

  for (const alert of activeAlerts) {
    const prev = prevState.alerts[alert.alertKey];
    const shouldNotify = !prev?.active || prev.severity !== alert.severity || (nowMs - prev.lastSentAtMs >= cooldownMs);
    if (!shouldNotify) continue;
    const payload = buildAlertPayload({
      environment: cfg.environment,
      event: 'alert',
      severity: alert.severity,
      alertKey: alert.alertKey,
      summary: alert.summary,
      ownerRole: cfg.ownerRole,
      observedAt,
      metrics: alert.metrics,
    });
    const res = await sendAlertNotification(cfg, payload);
    if (res.ok) {
      sent.push({ event: 'alert', alertKey: alert.alertKey, severity: alert.severity });
      nextState.alerts[alert.alertKey] = { active: true, lastSentAtMs: nowMs, severity: alert.severity };
    } else {
      failedDeliveries.push({ event: 'alert', alertKey: alert.alertKey, errorCode: res.errorCode ?? 'DELIVERY_FAILED' });
      // Keep the previously sent state untouched so severity escalations and new alerts retry on the next run.
      if (prev) nextState.alerts[alert.alertKey] = prev;
    }
  }

  for (const [keyRaw, prev] of Object.entries(prevState.alerts)) {
    const key = keyRaw as Exclude<AlertKey, 'monitor_test'>;
    if (!prev?.active || activeMap.has(key)) continue;
    // When Rock itself is unreachable, non-service_down alerts are unobservable and MUST NOT be falsely resolved.
    if (!probe.healthy && key !== 'service_down') continue;
    const payload = buildAlertPayload({
      environment: cfg.environment,
      event: 'resolved',
      severity: 'info',
      alertKey: key,
      summary: `Resolved: ${key}`,
      ownerRole: cfg.ownerRole,
      observedAt,
      metrics: {},
    });
    const res = await sendAlertNotification(cfg, payload);
    if (res.ok) {
      sent.push({ event: 'resolved', alertKey: key, severity: 'info' });
      delete nextState.alerts[key];
    } else {
      failedDeliveries.push({ event: 'resolved', alertKey: key, errorCode: res.errorCode ?? 'DELIVERY_FAILED' });
    }
  }

  return { ok: activeAlerts.length === 0 && failedDeliveries.length === 0, probe, activeAlerts, sent, failedDeliveries, state: nextState };
}

export async function sendTestAlert(cfg: MonitorConfig, nowMs = Date.now()): Promise<{ ok: boolean; status?: number; errorCode?: string; payload: AlertPayload }> {
  const payload = buildAlertPayload({
    environment: cfg.environment,
    event: 'test',
    severity: 'info',
    alertKey: 'monitor_test',
    summary: 'Rock monitor test notification',
    ownerRole: cfg.ownerRole,
    observedAt: new Date(nowMs).toISOString(),
    metrics: { test: 1 },
  });
  const res = await sendAlertNotification(cfg, payload);
  return { ...res, payload };
}

export function loadMonitorState(filePath: string): MonitorState {
  if (!existsSync(filePath)) return emptyMonitorState();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as MonitorState;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.alerts !== 'object' || parsed.alerts === null) {
      return emptyMonitorState();
    }
    return { alerts: parsed.alerts };
  } catch {
    return emptyMonitorState();
  }
}

export function saveMonitorState(filePath: string, state: MonitorState): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, filePath);
}
