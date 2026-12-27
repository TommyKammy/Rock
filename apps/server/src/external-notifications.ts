// External notification delivery (email via Nodemailer MIT-0, Slack via @slack/web-api MIT or SSRF-safe webhook).
// Strictly opt-in per user preference, sanitizes/HTML-escapes all content, never sends raw secrets/errors,
// and fails closed ('skipped' / 'failed' with fixed error codes) when transport config is missing or invalid.
import { type Db, runWithTenant } from '@rock/db';
import { WebClient } from '@slack/web-api';
import nodemailer from 'nodemailer';
import { safeRequest } from './ai-safe-http.ts';
import { logServerError, newErrorId } from './error-response.ts';

export type EmailMessage = { to: string; from: string; subject: string; text: string; html: string };
export type EmailSender = (msg: EmailMessage) => Promise<void>;
export type SlackMessage = { channel: string; text: string; title: string; body: string; kind: string };
export type SlackSender = (msg: SlackMessage) => Promise<void>;

let emailSenderForTest: EmailSender | undefined;
let slackSenderForTest: SlackSender | undefined;

/** Test seam only: inject a mock email transport without opening SMTP sockets. */
export function setEmailTransportForTest(sender: EmailSender | undefined): void {
  emailSenderForTest = sender;
}

/** Test seam only: inject a mock Slack sender without making external API/webhook calls. */
export function setSlackSenderForTest(sender: SlackSender | undefined): void {
  slackSenderForTest = sender;
}

export function escapeHtml(input: string): string {
  return String(input ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderNotificationEmail(title: string, body: string, kind: string): { subject: string; text: string; html: string } {
  const safeTitle = String(title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 180) || 'Rock notification';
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
    return { sender: emailSenderForTest, from: process.env.ROCK_SMTP_FROM?.trim() || 'noreply@rock.local' };
  }
  const host = process.env.ROCK_SMTP_HOST?.trim() ?? '';
  const from = process.env.ROCK_SMTP_FROM?.trim() ?? '';
  if (!host || !from) return null;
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
      await transport.sendMail({
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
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
export async function postSlackWebhook(webhookUrl: string, payload: { text: string }): Promise<number> {
  const isProd = (process.env.ROCK_ENV ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
    || (!process.env.ROCK_ENV?.trim() && !process.env.NODE_ENV?.trim());
  const u = new URL(webhookUrl);
  const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal && !isProd)) {
    throw new Error('SLACK_WEBHOOK_PROTOCOL_REJECTED');
  }
  if (u.username || u.password) throw new Error('SLACK_WEBHOOK_CREDENTIALS_REJECTED');

  const body = JSON.stringify(payload);
  const res = await safeRequest(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    body,
    timeoutMs: 5000,
    maxBytes: 4096,
    policy: {
      allowExplicitLoopback: !isProd,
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
      await client.chat.postMessage({ channel: msg.channel, text: msg.text });
    };
  }
  const webhookUrl = process.env.ROCK_SLACK_WEBHOOK_URL?.trim() ?? '';
  if (webhookUrl) {
    return async (msg) => {
      await postSlackWebhook(webhookUrl, { text: msg.text });
    };
  }
  return null;
}

export type ExternalDeliveryResult = { sent: number; failed: number; skipped: number };
const MAX_ATTEMPTS = 5;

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
  return 'EMAIL_SEND_FAILED';
}

/**
 * Claims pending external notification deliveries per tenant under RLS and sends them via
 * Nodemailer (email) or Slack Web API / SSRF-safe webhook. Never logs PII/message bodies/secrets.
 */
export async function deliverExternalNotifications(db: Db, options: { limit?: number } = {}): Promise<ExternalDeliveryResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));
  let sent = 0; let failed = 0; let skipped = 0;

  for (const tenantId of tenants) {
    await runWithTenant(tenantId, async () => {
      const claimed = await db.write(async (q) => (await q(
        `select d.id, d.notification_id, d.user_id, d.channel, d.attempts,
                n.kind, n.title, n.body, u.email as user_email, u.active as user_active,
                coalesce(p.slack_channel, '') as slack_channel
           from rock.notification_delivery d
           join rock.notification n on n.id = d.notification_id and n.tenant_id = d.tenant_id
           join rock.app_user u on u.id = d.user_id and u.tenant_id = d.tenant_id
           left join rock.notification_preference p on p.tenant_id = d.tenant_id and p.user_id = d.user_id
          where d.tenant_id = $1 and d.status = 'pending' and d.attempts < $3
          order by d.created_at, d.id
          limit $2
          for update of d skip locked`,
        [tenantId, limit, MAX_ATTEMPTS],
      )).rows);

      for (const row of claimed) {
        const channel = row.channel as 'email' | 'slack';
        const attempts = Number(row.attempts ?? 0) + 1;
        if (!row.user_active) {
          await db.write((q) => q(
            "update rock.notification_delivery set status = 'skipped', attempts = $2, last_error_code = 'RECIPIENT_INACTIVE', updated_at = now() where id = $1 and tenant_id = $3",
            [row.id, attempts, tenantId],
          ));
          skipped += 1;
          continue;
        }

        if (channel === 'email') {
          const emailCfg = configuredEmailSender();
          if (!emailCfg) {
            await db.write((q) => q(
              "update rock.notification_delivery set status = 'skipped', attempts = $2, last_error_code = 'SMTP_NOT_CONFIGURED', updated_at = now() where id = $1 and tenant_id = $3",
              [row.id, attempts, tenantId],
            ));
            skipped += 1;
            continue;
          }
          const to = String(row.user_email ?? '').trim();
          if (!to) {
            await db.write((q) => q(
              "update rock.notification_delivery set status = 'skipped', attempts = $2, last_error_code = 'EMAIL_RECIPIENT_MISSING', updated_at = now() where id = $1 and tenant_id = $3",
              [row.id, attempts, tenantId],
            ));
            skipped += 1;
            continue;
          }
          try {
            const rendered = renderNotificationEmail(String(row.title), String(row.body ?? ''), String(row.kind));
            await emailCfg.sender({ to, from: emailCfg.from, ...rendered });
            await db.write((q) => q(
              "update rock.notification_delivery set status = 'sent', attempts = $2, sent_at = now(), last_error_code = null, updated_at = now() where id = $1 and tenant_id = $3",
              [row.id, attempts, tenantId],
            ));
            sent += 1;
          } catch (e) {
            const code = mapSafeErrorCode('email', e);
            logServerError(newErrorId(), 'notification.deliver.email', e, { deliveryId: row.id, attempts, code });
            await db.write((q) => q(
              "update rock.notification_delivery set status = $4, attempts = $2, last_error_code = $3, updated_at = now() where id = $1 and tenant_id = $5",
              [row.id, attempts, code, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', tenantId],
            ));
            failed += 1;
          }
        } else {
          const slackSender = configuredSlackSender();
          if (!slackSender) {
            await db.write((q) => q(
              "update rock.notification_delivery set status = 'skipped', attempts = $2, last_error_code = 'SLACK_NOT_CONFIGURED', updated_at = now() where id = $1 and tenant_id = $3",
              [row.id, attempts, tenantId],
            ));
            skipped += 1;
            continue;
          }
          const title = String(row.title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 180);
          const body = String(row.body ?? '').trim().slice(0, 2000);
          const channelTarget = String(row.slack_channel ?? '').trim();
          try {
            await slackSender({
              channel: channelTarget,
              kind: String(row.kind ?? 'system'),
              title,
              body,
              text: `[Rock] ${title}${body ? `\n${body}` : ''}`,
            });
            await db.write((q) => q(
              "update rock.notification_delivery set status = 'sent', attempts = $2, sent_at = now(), last_error_code = null, updated_at = now() where id = $1 and tenant_id = $3",
              [row.id, attempts, tenantId],
            ));
            sent += 1;
          } catch (e) {
            const code = mapSafeErrorCode('slack', e);
            logServerError(newErrorId(), 'notification.deliver.slack', e, { deliveryId: row.id, attempts, code });
            await db.write((q) => q(
              "update rock.notification_delivery set status = $4, attempts = $2, last_error_code = $3, updated_at = now() where id = $1 and tenant_id = $5",
              [row.id, attempts, code, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', tenantId],
            ));
            failed += 1;
          }
        }
      }
    });
  }
  return { sent, failed, skipped };
}
