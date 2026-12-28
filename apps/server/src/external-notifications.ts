// External notification delivery (email via Nodemailer MIT-0, Slack via @slack/web-api MIT or SSRF-safe webhook).
// Strictly opt-in per user preference (re-checked at delivery time), sanitizes/HTML-escapes all content,
// never sends raw secrets/errors, uses atomic 'sending' claim + 'unknown' state on post-send DB errors
// (never duplicates on post-send failure), exponential backoff retries, and fail-closed 'skipped' when unconfigured.
import { type Db, runWithTenant } from '@rock/db';
import { WebClient } from '@slack/web-api';
import nodemailer from 'nodemailer';
import { safeRequest } from './ai-safe-http.ts';
import { logServerError, newErrorId } from './error-response.ts';
import { checkNotificationTargetVisibility } from './notification-access.ts';
import { isProduction } from './runtime-config.ts';

export type EmailMessage = { to: string; from: string; subject: string; text: string; html: string };
export type EmailSender = (msg: EmailMessage) => Promise<void>;
export type SlackMessage = { channel: string; text: string; title: string; body: string; kind: string };
export type SlackSender = (msg: SlackMessage) => Promise<void>;
export type SlackMode = 'bot' | 'webhook' | 'none';

let emailSenderForTest: EmailSender | undefined;
let slackSenderForTest: SlackSender | undefined;
let slackModeForTest: SlackMode | undefined;
let afterSendBeforeCommitForTest: ((deliveryId: string, channel: 'email' | 'slack') => Promise<void>) | undefined;

/** Test seam only: inject a mock email transport without opening SMTP sockets. */
export function setEmailTransportForTest(sender: EmailSender | undefined): void {
  emailSenderForTest = sender;
}

/** Test seam only: inject a mock Slack sender without making external API/webhook calls. */
export function setSlackSenderForTest(sender: SlackSender | undefined, mode?: SlackMode): void {
  slackSenderForTest = sender;
  slackModeForTest = mode;
}

/** Test seam only: simulate a DB failure after external send succeeds, before marking 'sent'. */
export function setAfterSendBeforeCommitForTest(hook: ((deliveryId: string, channel: 'email' | 'slack') => Promise<void>) | undefined): void {
  afterSendBeforeCommitForTest = hook;
}

/** Reports which Slack delivery mode is active without exposing credentials or URLs. */
export function currentSlackMode(): SlackMode {
  if (slackModeForTest) return slackModeForTest;
  if (process.env.ROCK_SLACK_BOT_TOKEN?.trim()) return 'bot';
  if (process.env.ROCK_SLACK_WEBHOOK_URL?.trim()) return 'webhook';
  return 'none';
}

export function escapeHtml(input: string): string {
  return String(input ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escapes Slack mrkdwn control characters so untrusted CRM text cannot trigger mentions or spoof links. */
export function escapeSlackMrkdwn(input: string): string {
  return String(input ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;

/**
 * Strictly validates a single RFC-5321-safe email address without display names, comments,
 * multiple recipients, quoting, whitespace, or control characters.
 */
export function isValidEmailAddress(input: string): boolean {
  if (typeof input !== 'string') return false;
  if (input.length === 0 || input.length > 254) return false;
  if (CONTROL_CHARS_RE.test(input)) return false;
  if (/[\s,;<>()"\\]/.test(input)) return false;
  const at = input.indexOf('@');
  if (at <= 0 || at !== input.lastIndexOf('@')) return false;
  const local = input.slice(0, at);
  const domain = input.slice(at + 1);
  if (local.length === 0 || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!EMAIL_LOCAL_RE.test(local)) return false;
  if (domain.length === 0 || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => EMAIL_LABEL_RE.test(label));
}

function sanitizeEmailSubject(input: string): string {
  return String(input ?? '').replace(CONTROL_CHARS_GLOBAL_RE, ' ').trim().slice(0, 180) || 'Rock notification';
}

export function renderNotificationEmail(title: string, body: string, kind: string): { subject: string; text: string; html: string } {
  const safeTitle = sanitizeEmailSubject(title);
  const safeBody = String(body ?? '').trim().slice(0, 2000);
  const safeKind = String(kind ?? 'system').replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'system';
  const text = `${safeTitle}\n\n${safeBody}\n\n---\nRock Notification (${safeKind})`;
  const html = [
    '<!doctype html><html lang="ja"><body style="font-family:sans-serif;color:#111;line-height:1.6;">',
    '<div style="max-width:560px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:8px;">',
    `<p style="margin:0 0 8px;font-size:12px;color:#6b7280;">Rock 通知 (${escapeHtml(safeKind)})</p>`,
    `<h1 style="margin:0 0 12px;font-size:16px;">${escapeHtml(safeTitle)}</h1>`,
    `<p style="margin:0;white-space:pre-wrap;font-size:14px;">${escapeHtml(safeBody)}</p>`,
    '</div></body></html>',
  ].join('');
  return { subject: `[Rock] ${safeTitle}`, text, html };
}

function configuredEmailSender(): { sender: EmailSender; from: string } | null {
  if (emailSenderForTest) {
    const testFrom = process.env.ROCK_SMTP_FROM?.trim() || 'noreply@rock.local';
    if (!isValidEmailAddress(testFrom)) return null;
    return { sender: emailSenderForTest, from: testFrom };
  }
  const host = process.env.ROCK_SMTP_HOST?.trim() ?? '';
  const from = process.env.ROCK_SMTP_FROM?.trim() ?? '';
  if (!host || !from || !isValidEmailAddress(from)) return null;
  const rawPort = Number(process.env.ROCK_SMTP_PORT ?? 587);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 587;
  const secure = ['1', 'true', 'yes'].includes((process.env.ROCK_SMTP_SECURE ?? '').trim().toLowerCase());
  const user = process.env.ROCK_SMTP_USER?.trim() ?? '';
  const pass = process.env.ROCK_SMTP_PASS ?? '';
  const transport = nodemailer.createTransport({
    host,
    port,
    secure,
    ...(user ? { auth: { user, pass } } : {}),
  });
  return {
    from,
    sender: async (msg) => {
      if (!isValidEmailAddress(msg.from)) throw new Error('EMAIL_SENDER_INVALID');
      if (!isValidEmailAddress(msg.to)) throw new Error('EMAIL_RECIPIENT_INVALID');
      const subject = sanitizeEmailSubject(msg.subject);
      await transport.sendMail({
        from: msg.from,
        to: msg.to,
        subject,
        text: msg.text,
        html: msg.html,
      });
    },
  };
}

function notificationAllowedHosts(): string[] {
  return (process.env.ROCK_NOTIFICATION_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Validates and sends a Slack incoming webhook payload via safeRequest (DNS pinning, no redirects). */
export async function postSlackWebhook(webhookUrl: string, payload: { text: string; mrkdwn?: boolean }): Promise<number> {
  const prod = isProduction(process.env);
  const u = new URL(webhookUrl);
  const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal && !prod)) {
    throw new Error('SLACK_WEBHOOK_PROTOCOL_REJECTED');
  }
  if (u.username || u.password) throw new Error('SLACK_WEBHOOK_CREDENTIALS_REJECTED');

  const body = JSON.stringify({ text: payload.text, mrkdwn: false });
  const res = await safeRequest(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    body,
    timeoutMs: 5000,
    maxBytes: 4096,
    policy: {
      allowExplicitLoopback: !prod,
      allowedHosts: notificationAllowedHosts(),
    },
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error('SLACK_WEBHOOK_REDIRECT_REJECTED');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`SLACK_WEBHOOK_HTTP_${res.status}`);
  }
  return res.status;
}

function configuredSlackSender(): SlackSender | null {
  if (slackSenderForTest) return slackSenderForTest;
  const botToken = process.env.ROCK_SLACK_BOT_TOKEN?.trim() ?? '';
  if (botToken) {
    const client = new WebClient(botToken);
    return async (msg) => {
      if (!msg.channel) throw new Error('SLACK_CHANNEL_MISSING');
      await client.chat.postMessage({ channel: msg.channel, text: msg.text, mrkdwn: false });
    };
  }
  const webhookUrl = process.env.ROCK_SLACK_WEBHOOK_URL?.trim() ?? '';
  if (webhookUrl) {
    return async (msg) => {
      await postSlackWebhook(webhookUrl, { text: msg.text, mrkdwn: false });
    };
  }
  return null;
}

export type ExternalDeliveryResult = { sent: number; failed: number; skipped: number; unknown: number; staleRecovered: number };
export const MAX_DELIVERY_ATTEMPTS = 5;
export const STALE_SENDING_SECONDS = 300;

/**
 * Transitions abandoned 'sending' rows (e.g. from process crash or network drop) to 'unknown'
 * so operators can detect and reconcile them without risking automatic duplicate resend.
 */
export async function reconcileStaleSendingDeliveries(db: Db, options: { olderThanSeconds?: number } = {}): Promise<number> {
  const olderThanSeconds = Math.max(30, Math.trunc(options.olderThanSeconds ?? STALE_SENDING_SECONDS));
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));
  let recovered = 0;
  for (const tenantId of tenants) {
    await runWithTenant(tenantId, async () => {
      const r = await db.write((q) => q(
        `update rock.notification_delivery
            set status = 'unknown',
                last_error_code = 'STALE_SENDING_RECOVERED',
                updated_at = now()
          where tenant_id = $1
            and status = 'sending'
            and updated_at < now() - make_interval(secs => $2)`,
        [tenantId, olderThanSeconds],
      ));
      recovered += r.rowCount ?? 0;
    });
  }
  return recovered;
}

export function retryDelaySeconds(attempts: number): number {
  return Math.min(3600, 30 * (2 ** Math.max(0, attempts - 1)));
}

function mapSafeErrorCode(channel: 'email' | 'slack', err: unknown): string {
  const msg = err instanceof Error ? err.message : '';
  if (channel === 'slack') {
    if (msg === 'SLACK_WEBHOOK_REDIRECT_REJECTED' || msg.startsWith('redirect_not_allowed')) return 'SLACK_REDIRECT_REJECTED';
    if (msg === 'SLACK_WEBHOOK_PROTOCOL_REJECTED') return 'SLACK_URL_REJECTED';
    if (msg === 'SLACK_WEBHOOK_CREDENTIALS_REJECTED') return 'SLACK_URL_REJECTED';
    if (msg === 'SLACK_CHANNEL_MISSING') return 'SLACK_CHANNEL_MISSING';
    if (msg === 'unsafe_provider_host' || /private|loopback|blocked|not allowed/i.test(msg)) return 'SLACK_DESTINATION_BLOCKED';
    return 'SLACK_SEND_FAILED';
  }
  if (msg === 'EMAIL_RECIPIENT_MISSING') return 'EMAIL_RECIPIENT_MISSING';
  if (msg === 'EMAIL_RECIPIENT_INVALID') return 'EMAIL_RECIPIENT_INVALID';
  if (msg === 'EMAIL_SENDER_INVALID') return 'EMAIL_SENDER_INVALID';
  const errCode = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (errCode === 'EENVELOPE') return 'EMAIL_ENVELOPE_REJECTED';
  if (errCode === 'ENOAUTH' || errCode === 'EAUTH') return 'EMAIL_AUTH_FAILED';
  if (errCode === 'ECONNECTION' || errCode === 'ETIMEDOUT' || errCode === 'ESOCKET' || errCode === 'ECONNREFUSED') {
    return 'EMAIL_CONNECTION_FAILED';
  }
  return 'EMAIL_SEND_FAILED';
}

async function markSkipped(db: Db, tenantId: string, id: string, attempts: number, code: string): Promise<void> {
  await db.write((q) => q(
    "update rock.notification_delivery set status = 'skipped', last_error_code = $2, updated_at = now() where id = $1 and tenant_id = $3 and status = 'sending' and attempts = $4",
    [id, code, tenantId, attempts],
  ));
}

async function markSentOrUnknown(db: Db, tenantId: string, id: string, attempts: number, channel: 'email' | 'slack'): Promise<'sent' | 'unknown'> {
  try {
    if (afterSendBeforeCommitForTest) {
      await afterSendBeforeCommitForTest(id, channel);
    }
    const r = await db.write((q) => q(
      "update rock.notification_delivery set status = 'sent', sent_at = now(), last_error_code = null, updated_at = now() where id = $1 and tenant_id = $2 and status = 'sending' and attempts = $3",
      [id, tenantId, attempts],
    ));
    return (r.rowCount ?? 0) > 0 ? 'sent' : 'unknown';
  } catch (dbErr) {
    // External send ALREADY succeeded. Never revert to 'pending' (would cause duplicate resend).
    logServerError(newErrorId(), `notification.deliver.${channel}.post_send_db`, dbErr, { deliveryId: id });
    await db.write((q) => q(
      "update rock.notification_delivery set status = 'unknown', last_error_code = 'POST_SEND_DB_FAILED', updated_at = now() where id = $1 and tenant_id = $2 and status = 'sending' and attempts = $3",
      [id, tenantId, attempts],
    )).catch(() => undefined);
    return 'unknown';
  }
}

async function markRetryOrFailed(db: Db, tenantId: string, id: string, channel: 'email' | 'slack', attempts: number, err: unknown): Promise<boolean> {
  const code = mapSafeErrorCode(channel, err);
  logServerError(newErrorId(), `notification.deliver.${channel}`, err, { deliveryId: id, attempts, code });
  if (attempts >= MAX_DELIVERY_ATTEMPTS) {
    const r = await db.write((q) => q(
      "update rock.notification_delivery set status = 'failed', last_error_code = $2, updated_at = now() where id = $1 and tenant_id = $3 and status = 'sending' and attempts = $4",
      [id, code, tenantId, attempts],
    ));
    return (r.rowCount ?? 0) > 0;
  }
  const delaySec = retryDelaySeconds(attempts);
  const r = await db.write((q) => q(
    "update rock.notification_delivery set status = 'pending', last_error_code = $2, next_attempt_at = now() + make_interval(secs => $3), updated_at = now() where id = $1 and tenant_id = $4 and status = 'sending' and attempts = $5",
    [id, code, delaySec, tenantId, attempts],
  ));
  return (r.rowCount ?? 0) > 0;
}

/**
 * Atomically claims due pending external notification deliveries (status -> 'sending', attempts + 1)
 * per tenant under RLS, re-checks opt-in preference at delivery time, and sends via Nodemailer (email)
 * or Slack Web API / SSRF-safe webhook. Never logs PII/message bodies/secrets and never resends on post-send DB errors.
 */
export async function deliverExternalNotifications(db: Db, options: { limit?: number } = {}): Promise<ExternalDeliveryResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const staleRecovered = await reconcileStaleSendingDeliveries(db);
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));
  let sent = 0; let failed = 0; let skipped = 0; let unknown = 0;

  for (const tenantId of tenants) {
    await runWithTenant(tenantId, async () => {
      // Claim and process one due row at a time so:
      // (a) turning off preferences mid-batch stops subsequent queued rows immediately, and
      // (b) a crash or DB error never strands unstarted rows in 'sending'.
      for (let processed = 0; processed < limit; processed += 1) {
        const claimed = await db.write(async (q) => (await q(
          `with due as (
             select d.id
               from rock.notification_delivery d
              where d.tenant_id = $1
                and d.status = 'pending'
                and d.attempts < $2
                and d.next_attempt_at <= now()
              order by d.next_attempt_at, d.created_at, d.id
              limit 1
              for update of d skip locked
           ),
           locked as (
             update rock.notification_delivery d
                set status = 'sending',
                    attempts = d.attempts + 1,
                    updated_at = now()
               from due
              where d.id = due.id and d.tenant_id = $1
             returning d.id, d.notification_id, d.user_id, d.channel, d.attempts
           )
           select l.id, l.notification_id, l.user_id, l.channel, l.attempts,
                  n.kind, n.title, n.body, n.link_type, n.link_id, u.email as user_email, u.active as user_active,
                  p.email_enabled, p.slack_enabled, p.kinds as pref_kinds,
                  coalesce(p.slack_channel, '') as slack_channel
             from locked l
             join rock.notification n on n.id = l.notification_id and n.tenant_id = $1
             join rock.app_user u on u.id = l.user_id and u.tenant_id = $1
             left join rock.notification_preference p on p.tenant_id = $1 and p.user_id = l.user_id`,
          [tenantId, MAX_DELIVERY_ATTEMPTS],
        )).rows);

        const row = claimed[0];
        if (!row) break;

        const channel = row.channel as 'email' | 'slack';
        const attempts = Number(row.attempts ?? 1);
        const kind = String(row.kind ?? 'system');

        if (!row.user_active) {
          await markSkipped(db, tenantId, row.id, attempts, 'RECIPIENT_INACTIVE');
          skipped += 1;
          continue;
        }

        // Re-check opt-in preference at the moment this row is claimed for send.
        const allowedKinds = Array.isArray(row.pref_kinds) ? row.pref_kinds.map(String) : [];
        const channelEnabled = channel === 'email' ? Boolean(row.email_enabled) : Boolean(row.slack_enabled);
        if (!channelEnabled || !allowedKinds.includes(kind)) {
          await markSkipped(db, tenantId, row.id, attempts, 'PREFERENCE_DISABLED');
          skipped += 1;
          continue;
        }

        // Re-check live recipient target visibility right before delivery (and on every retry).
        const visibility = await checkNotificationTargetVisibility(
          db,
          tenantId,
          String(row.user_id),
          kind,
          String(row.link_type ?? ''),
          row.link_id ? String(row.link_id) : null,
        );
        if (visibility === 'denied') {
          await markSkipped(db, tenantId, row.id, attempts, 'TARGET_NOT_VISIBLE');
          skipped += 1;
          continue;
        }
        if (visibility === 'error') {
          const updated = await markRetryOrFailed(db, tenantId, row.id, channel, attempts, new Error('TARGET_VISIBILITY_CHECK_FAILED'));
          if (updated) failed += 1; else unknown += 1;
          continue;
        }

        if (channel === 'email') {
          const emailCfg = configuredEmailSender();
          if (!emailCfg) {
            await markSkipped(db, tenantId, row.id, attempts, 'SMTP_NOT_CONFIGURED');
            skipped += 1;
            continue;
          }
          const to = String(row.user_email ?? '').trim();
          if (!to) {
            await markSkipped(db, tenantId, row.id, attempts, 'EMAIL_RECIPIENT_MISSING');
            skipped += 1;
            continue;
          }
          if (!isValidEmailAddress(to)) {
            await markSkipped(db, tenantId, row.id, attempts, 'EMAIL_RECIPIENT_INVALID');
            skipped += 1;
            continue;
          }
          let sendOk = false;
          try {
            const rendered = renderNotificationEmail(String(row.title), String(row.body ?? ''), kind);
            await emailCfg.sender({ to, from: emailCfg.from, ...rendered });
            sendOk = true;
          } catch (e) {
            const updated = await markRetryOrFailed(db, tenantId, row.id, 'email', attempts, e);
            if (updated) failed += 1; else unknown += 1;
          }
          if (sendOk) {
            const outcome = await markSentOrUnknown(db, tenantId, row.id, attempts, 'email');
            if (outcome === 'sent') sent += 1; else unknown += 1;
          }
        } else {
          const slackSender = configuredSlackSender();
          if (!slackSender) {
            await markSkipped(db, tenantId, row.id, attempts, 'SLACK_NOT_CONFIGURED');
            skipped += 1;
            continue;
          }
          const title = escapeSlackMrkdwn(String(row.title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 180));
          const body = escapeSlackMrkdwn(String(row.body ?? '').trim().slice(0, 2000));
          const channelTarget = String(row.slack_channel ?? '').trim();
          let sendOk = false;
          try {
            await slackSender({
              channel: channelTarget,
              kind,
              title,
              body,
              text: `[Rock] ${title}${body ? `\n${body}` : ''}`,
            });
            sendOk = true;
          } catch (e) {
            const updated = await markRetryOrFailed(db, tenantId, row.id, 'slack', attempts, e);
            if (updated) failed += 1; else unknown += 1;
          }
          if (sendOk) {
            const outcome = await markSentOrUnknown(db, tenantId, row.id, attempts, 'slack');
            if (outcome === 'sent') sent += 1; else unknown += 1;
          }
        }
      }
    });
  }
  return { sent, failed, skipped, unknown, staleRecovered };
}
