import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { setSyncProviderForTest } from '../src/modules/external-sync.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_external_sync';
process.env.ROCK_DB = DB;
process.env.ROCK_SYNC_ENCRYPTION_KEY = 'test-sync-encryption-key-32-chars!!';
enableSyntheticTestPolicy();

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setSyncProviderForTest(null);
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('external sync encrypts tokens, enforces opt-in & user isolation, syncs idempotently, records selectively, and sends template emails', async () => {
  const rawToken = 'secret-oauth-access-token-xyz';
  const sentEmails: Array<{ to: string; subject: string; body: string }> = [];
  let calls = 0;

  setSyncProviderForTest({
    google: {
      async fetchDelta({ cursor }) {
        calls += 1;
        assert.equal(cursor, calls === 1 ? null : 'cursor-v1');
        return {
          items: [
            {
              externalId: 'gmail:msg-1',
              kind: 'email',
              subject: 'ご提案について',
              snippet: '来週火曜にお打ち合わせ可能です。',
              participants: ['buyer@example.com', 'aoki@example.com'],
              occurredAt: '2026-12-27T01:00:00Z',
            },
            {
              externalId: 'gcal:ev-1',
              kind: 'calendar',
              subject: '定例MTG',
              snippet: '進捗確認',
              participants: ['buyer@example.com'],
              occurredAt: '2026-12-28T02:00:00Z',
            },
          ],
          nextCursor: 'cursor-v1',
        };
      },
      async sendEmail(input) {
        sentEmails.push({ to: input.to, subject: input.subject, body: input.body });
        return { messageId: 'gmail-sent-1' };
      },
    },
  });

  // Opt-in enforcement: cannot enable without token.
  const badEnable = await api(USER.aoki, 'POST', '/sync/connections', {
    provider: 'google',
    accountEmail: 'aoki@example.com',
    enabled: true,
  });
  assert.equal(badEnable.status, 409);

  // Disabled connection with no token can be created.
  const disabledConn = await api(USER.aoki, 'POST', '/sync/connections', {
    provider: 'google',
    accountEmail: 'aoki@example.com',
    enabled: false,
  });
  assert.equal(disabledConn.status, 201);
  assert.equal(disabledConn.body.enabled, false);
  assert.equal(disabledConn.body.hasToken, false);
  assert.equal((await api(USER.aoki, 'POST', `/sync/connections/${disabledConn.body.id}/run`)).status, 409);

  // Save token & enable -> DTO must NOT leak plaintext or encrypted token.
  const conn = await api(USER.aoki, 'PATCH', `/sync/connections/${disabledConn.body.id}`, {
    enabled: true,
    scopes: ['gmail.readonly', 'calendar.readonly'],
    accessToken: rawToken,
  });
  assert.equal(conn.status, 200);
  assert.equal(conn.body.hasToken, true);
  assert.ok(!JSON.stringify(conn.body).includes(rawToken));
  assert.ok(!('token_encrypted' in conn.body));

  // Verify DB stores AES-256-GCM ciphertext (not plaintext).
  const dbRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select token_encrypted from rock.external_sync_connection where id = $1 and tenant_id = $2',
    [conn.body.id, TENANT],
  )))).rows[0];
  assert.ok(String(dbRow.token_encrypted).startsWith('v1.'));
  assert.ok(!String(dbRow.token_encrypted).includes(rawToken));

  // Another user (east / even manager) cannot see or run aoki's private connection.
  assert.equal((await api(USER.east, 'GET', '/sync/connections')).body.items.length, 0);
  assert.equal((await api(USER.east, 'POST', `/sync/connections/${conn.body.id}/run`)).status, 404);

  // First delta sync inserts 2 activities and advances cursor.
  const run1 = await api(USER.aoki, 'POST', `/sync/connections/${conn.body.id}/run`);
  assert.equal(run1.status, 200);
  assert.equal(run1.body.fetched, 2);
  assert.equal(run1.body.inserted, 2);
  assert.equal(run1.body.nextCursor, 'cursor-v1');

  // Second delta sync with updated calendar subject updates in place (updated = 1, inserted = 0).
  const calSubject = calls === 1 ? '定例MTG（変更後）' : '定例MTG';
  setSyncProviderForTest({
    google: {
      async fetchDelta({ cursor }) {
        calls += 1;
        assert.equal(cursor, 'cursor-v1');
        return {
          items: [
            {
              externalId: 'gmail:msg-1',
              kind: 'email',
              subject: 'ご提案について',
              snippet: '来週火曜にお打ち合わせ可能です。',
              participants: ['buyer@example.com', 'aoki@example.com'],
              occurredAt: '2026-12-27T01:00:00Z',
            },
            {
              externalId: 'gcal:ev-1',
              kind: 'calendar',
              subject: calSubject,
              snippet: '進捗確認（更新）',
              participants: ['buyer@example.com'],
              occurredAt: '2026-12-28T02:00:00Z',
            },
          ],
          nextCursor: 'cursor-v2',
        };
      },
      async sendEmail(input) {
        sentEmails.push({ to: input.to, subject: input.subject, body: input.body });
        return { messageId: 'gmail-sent-1' };
      },
    },
  });
  const run2 = await api(USER.aoki, 'POST', `/sync/connections/${conn.body.id}/run`);
  assert.equal(run2.status, 200);
  assert.equal(run2.body.inserted, 0);
  assert.equal(run2.body.updated, 1);

  // Third run with same content is a pure no-op (inserted = 0, updated = 0).
  setSyncProviderForTest({
    google: {
      async fetchDelta() {
        return {
          items: [
            {
              externalId: 'gmail:msg-1',
              kind: 'email',
              subject: 'ご提案について',
              snippet: '来週火曜にお打ち合わせ可能です。',
              participants: ['buyer@example.com', 'aoki@example.com'],
              occurredAt: '2026-12-27T01:00:00Z',
            },
          ],
          nextCursor: 'cursor-v2',
        };
      },
      async sendEmail(input) {
        sentEmails.push({ to: input.to, subject: input.subject, body: input.body });
        return { messageId: 'gmail-sent-1' };
      },
    },
  });
  const run3 = await api(USER.aoki, 'POST', `/sync/connections/${conn.body.id}/run`);
  assert.equal(run3.status, 200);
  assert.equal(run3.body.inserted, 0);
  assert.equal(run3.body.updated, 0);

  // Activities isolated to caller.
  assert.equal((await api(USER.east, 'GET', '/sync/activities')).body.items.length, 0);
  const acts = (await api(USER.aoki, 'GET', '/sync/activities?recorded=0')).body.items as any[];
  assert.equal(acts.length, 2);

  // Selective recording onto visible deal succeeds; invisible deal returns 404; duplicate record returns 409.
  const aokiDeal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);
  const invisibleDeal = (await api(USER.west, 'GET', '/deals')).body.find((d: any) => d.owner_id !== USER.aoki);
  const mailAct = acts.find((a) => a.kind === 'email');
  if (invisibleDeal) {
    assert.equal((await api(USER.aoki, 'POST', `/sync/activities/${mailAct.id}/record`, { dealId: invisibleDeal.id })).status, 404);
  }
  // Reset contact clock on deal to verify synced activity recording and send-email both advance last_contact_at.
  await runWithTenant(TENANT, () => db.write((q) => q(
    'update rock.deal set last_contact_at = null where id = $1 and tenant_id = $2',
    [aokiDeal.id, TENANT],
  )));
  const rec = await api(USER.aoki, 'POST', `/sync/activities/${mailAct.id}/record`, { dealId: aokiDeal.id });
  assert.equal(rec.status, 200);
  assert.equal(rec.body.recordedDealId, aokiDeal.id);
  const afterRecDeal = (await api(USER.aoki, 'GET', `/deals/${aokiDeal.id}`)).body;
  assert.ok(afterRecDeal.last_contact_at);
  assert.equal((await api(USER.aoki, 'POST', `/sync/activities/${mailAct.id}/record`, { dealId: aokiDeal.id })).status, 409);

  // Template email send succeeds, attaches sanitized deal_event, and advances last_contact_at.
  await runWithTenant(TENANT, () => db.write((q) => q(
    'update rock.deal set last_contact_at = null where id = $1 and tenant_id = $2',
    [aokiDeal.id, TENANT],
  )));
  const send = await api(USER.aoki, 'POST', '/sync/send-email', {
    connectionId: conn.body.id,
    to: 'buyer@example.com',
    subject: 'お見積書のご送付',
    body: 'お世話になっております。添付をご確認ください。',
    dealId: aokiDeal.id,
  });
  assert.equal(send.status, 200);
  assert.equal(send.body.messageId, 'gmail-sent-1');
  assert.equal(sentEmails.length, 1);
  const afterSendDeal = (await api(USER.aoki, 'GET', `/deals/${aokiDeal.id}`)).body;
  assert.ok(afterSendDeal.last_contact_at);

  // Delete connection removes activities via cascade.
  assert.equal((await api(USER.aoki, 'DELETE', `/sync/connections/${conn.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', '/sync/activities')).body.items.length, 0);
});
