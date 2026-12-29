import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { processScheduledExternalSyncs, setSyncProviderForTest } from '../src/modules/external-sync.ts';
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

  // Disabled connection with no token can be created (disable knownContactsOnly to test raw delta behavior).
  const disabledConn = await api(USER.aoki, 'POST', '/sync/connections', {
    provider: 'google',
    accountEmail: 'aoki@example.com',
    enabled: false,
    knownContactsOnly: false,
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

test('external sync supports OAuth PKCE start/callback, state replay protection, refresh, needs_reauth recovery, revoke, knownContactsOnly filtering, send error recovery, and scheduled polling', async () => {
  let refreshCalls = 0;
  let refreshShouldFail = false;
  let shouldReturn401 = false;
  let sendShouldFail = false;
  let revokedToken: string | null = null;
  let deltaCalls = 0;

  setSyncProviderForTest({
    google: {
      async exchangeCode({ code, codeVerifier }) {
        assert.equal(code, 'valid-auth-code');
        assert.ok(codeVerifier.length >= 20);
        return {
          accessToken: 'oauth-access-v1',
          refreshToken: 'oauth-refresh-v1',
          expiresInSec: 3600,
          accountEmail: 'aoki@rock-sync.example',
          scopes: ['gmail.readonly', 'calendar.readonly'],
        };
      },
      async refreshAccessToken({ refreshToken }) {
        refreshCalls += 1;
        assert.equal(refreshToken, 'oauth-refresh-v1');
        if (refreshShouldFail) throw new Error('invalid_grant');
        return { accessToken: 'oauth-access-v2', refreshToken: 'oauth-refresh-v1', expiresInSec: 3600 };
      },
      async revokeToken({ token }) {
        revokedToken = token;
      },
      async fetchDelta({ accessToken }) {
        deltaCalls += 1;
        if (shouldReturn401 && accessToken === 'oauth-access-v1') {
          const err: any = new Error('Unauthorized');
          err.status = 401;
          throw err;
        }
        return {
          items: [
            {
              externalId: 'gmail:known-1',
              kind: 'email',
              subject: '既知取引先とのメール',
              snippet: 'お見積り確認',
              participants: ['Aoki <aoki@rock-sync.example>', 'Client <known-client@known-domain.example>'],
              occurredAt: '2026-12-28T01:00:00Z',
            },
            {
              externalId: 'gmail:unknown-1',
              kind: 'email',
              subject: '無関係なメルマガ',
              snippet: '広告メール',
              participants: ['spam@unrelated-newsletter.example', 'aoki@rock-sync.example'],
              occurredAt: '2026-12-28T01:05:00Z',
            },
          ],
          nextCursor: 'oauth-cursor-1',
        };
      },
      async sendEmail() {
        if (sendShouldFail) throw new Error('SMTP 550 temporary failure');
        return { messageId: 'msg-recovered-1' };
      },
    },
  });

  // Seed one known account domain so knownContactsOnly=true (default) matches it.
  await runWithTenant(TENANT, () => db.write((q) => q(
    "insert into rock.account (tenant_id, name, owner_id, website) values ($1, 'Known Sync Co', $2, 'https://www.known-domain.example')",
    [TENANT, USER.aoki],
  )));

  // 1. OAuth PKCE start & callback + replay/cross-user rejection.
  const start = await api(USER.aoki, 'POST', '/sync/oauth/google/start', {});
  assert.equal(start.status, 200);
  assert.ok(start.body.authorizeUrl.includes('code_challenge_method=S256'));
  assert.ok(start.body.state);

  // Another user cannot consume aoki's state.
  assert.equal((await api(USER.east, 'POST', '/sync/oauth/google/callback', {
    code: 'valid-auth-code',
    state: start.body.state,
  })).status, 400);

  const cb = await api(USER.aoki, 'POST', '/sync/oauth/google/callback', {
    code: 'valid-auth-code',
    state: start.body.state,
  });
  assert.equal(cb.status, 200);
  assert.equal(cb.body.status, 'connected');
  assert.equal(cb.body.hasToken, true);
  assert.equal(cb.body.hasRefreshToken, true);
  assert.equal(cb.body.knownContactsOnly, true);
  assert.ok(!JSON.stringify(cb.body).includes('oauth-access-v1'));
  assert.ok(!JSON.stringify(cb.body).includes('oauth-refresh-v1'));

  // Replaying consumed state fails cleanly.
  assert.equal((await api(USER.aoki, 'POST', '/sync/oauth/google/callback', {
    code: 'valid-auth-code',
    state: start.body.state,
  })).status, 400);

  // 2. Default knownContactsOnly=true imports known domain email and skips unknown newsletter.
  const runFiltered = await api(USER.aoki, 'POST', `/sync/connections/${cb.body.id}/run`);
  assert.equal(runFiltered.status, 200);
  assert.equal(runFiltered.body.inserted, 1);
  assert.equal(runFiltered.body.skippedUnknown, 1);
  assert.equal(runFiltered.body.nextCursor, 'oauth-cursor-1');

  // Widening filter from knownContactsOnly=true to false resets syncCursor so skipped items are revisited.
  const widened = await api(USER.aoki, 'PATCH', `/sync/connections/${cb.body.id}`, { knownContactsOnly: false });
  assert.equal(widened.status, 200);
  assert.equal(widened.body.knownContactsOnly, false);
  assert.equal(widened.body.syncCursor, null);
  const runUnfiltered = await api(USER.aoki, 'POST', `/sync/connections/${cb.body.id}/run`);
  assert.equal(runUnfiltered.status, 200);
  assert.equal(runUnfiltered.body.inserted, 1);
  assert.equal(runUnfiltered.body.skippedUnknown, 0);
  // Restore knownContactsOnly=true for remaining checks.
  assert.equal((await api(USER.aoki, 'PATCH', `/sync/connections/${cb.body.id}`, { knownContactsOnly: true })).status, 200);

  // 3. 401 triggers automatic refresh and single retry.
  shouldReturn401 = true;
  const runRefreshed = await api(USER.aoki, 'POST', `/sync/connections/${cb.body.id}/run`);
  assert.equal(runRefreshed.status, 200);
  assert.equal(refreshCalls, 1);
  shouldReturn401 = false;

  // 4. Send-email ambiguous failure sets EMAIL_SEND_UNKNOWN and returns 502 (prevents blind duplicate resend); subsequent success clears it.
  sendShouldFail = true;
  const sendFail = await api(USER.aoki, 'POST', '/sync/send-email', {
    connectionId: cb.body.id,
    to: 'known-client@known-domain.example',
    subject: 'テスト失敗',
    body: '本文',
  });
  assert.equal(sendFail.status, 502);
  assert.equal(sendFail.body.code, 'EMAIL_SEND_UNKNOWN');
  let list = (await api(USER.aoki, 'GET', '/sync/connections')).body.items as any[];
  assert.equal(list[0].lastErrorCode, 'EMAIL_SEND_UNKNOWN');

  sendShouldFail = false;
  const sendOk = await api(USER.aoki, 'POST', '/sync/send-email', {
    connectionId: cb.body.id,
    to: 'known-client@known-domain.example',
    subject: '再送信テスト',
    body: '本文',
  });
  assert.equal(sendOk.status, 200);
  assert.equal(sendOk.body.recorded, true);
  list = (await api(USER.aoki, 'GET', '/sync/connections')).body.items as any[];
  assert.equal(list[0].lastErrorCode, null);

  // 5. Expiring token with failing refresh moves connection to needs_reauth.
  await runWithTenant(TENANT, () => db.write((q) => q(
    "update rock.external_sync_connection set token_expires_at = now() - interval '5 minutes' where id = $1 and tenant_id = $2",
    [cb.body.id, TENANT],
  )));
  refreshShouldFail = true;
  const expiredRun = await api(USER.aoki, 'POST', `/sync/connections/${cb.body.id}/run`);
  assert.equal(expiredRun.status, 401);
  assert.equal(expiredRun.body.code, 'TOKEN_EXPIRED_REAUTH_REQUIRED');
  list = (await api(USER.aoki, 'GET', '/sync/connections')).body.items as any[];
  assert.equal(list[0].status, 'needs_reauth');
  assert.equal(list[0].enabled, false);

  // 6. Re-OAuth recovers from needs_reauth, and scheduled polling syncs stale connections.
  refreshShouldFail = false;
  const restart = await api(USER.aoki, 'POST', '/sync/oauth/google/start', {});
  const recovered = await api(USER.aoki, 'POST', '/sync/oauth/google/callback', {
    code: 'valid-auth-code',
    state: restart.body.state,
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.status, 'connected');
  assert.equal(recovered.body.lastErrorCode, null);
  await runWithTenant(TENANT, () => db.write((q) => q(
    "update rock.external_sync_connection set last_synced_at = now() - interval '10 minutes' where id = $1 and tenant_id = $2",
    [cb.body.id, TENANT],
  )));
  const beforePoll = deltaCalls;
  const poll = await processScheduledExternalSyncs(db);
  assert.equal(poll.synced, 1);
  assert.equal(poll.errors, 0);
  assert.equal(deltaCalls, beforePoll + 1);

  // Verify deactivated user is skipped by scheduled polling.
  await runWithTenant(TENANT, () => db.write((q) => q(
    "update rock.external_sync_connection set last_synced_at = now() - interval '10 minutes' where id = $1 and tenant_id = $2",
    [cb.body.id, TENANT],
  )));
  await db.write((q) => q('update rock.app_user set active = false where id = $1 and tenant_id = $2', [USER.aoki, TENANT]));
  const skippedPoll = await processScheduledExternalSyncs(db);
  assert.equal(skippedPoll.synced, 0);
  await db.write((q) => q('update rock.app_user set active = true where id = $1 and tenant_id = $2', [USER.aoki, TENANT]));

  // Verify rock_app has no UPDATE privilege on external_sync_oauth_state.
  const canUpdateState = (await db.read((q) => q(
    "select has_table_privilege('rock_app', 'rock.external_sync_oauth_state', 'UPDATE') as ok",
  ))).rows[0]?.ok;
  assert.equal(canUpdateState, false);

  // 7. Revoke clears tokens upstream and locally.
  const rev = await api(USER.aoki, 'POST', `/sync/connections/${cb.body.id}/revoke`, {});
  assert.equal(rev.status, 200);
  assert.equal(rev.body.hasToken, false);
  assert.equal(rev.body.hasRefreshToken, false);
  assert.equal(rev.body.enabled, false);
  assert.equal(rev.body.status, 'disconnected');
  assert.equal(rev.body.upstreamRevoked, true);
  assert.equal(revokedToken, 'oauth-refresh-v1');
});

test('concurrent token refreshes coalesce into a single refresh call and preserve rotated tokens', async () => {
  let refreshCount = 0;
  let activeRefresh = 'rot-refresh-1';
  setSyncProviderForTest({
    google: {
      async refreshAccessToken({ refreshToken }) {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        if (refreshToken !== activeRefresh) {
          throw new Error('invalid_grant');
        }
        activeRefresh = 'rot-refresh-2';
        return { accessToken: 'rot-access-2', refreshToken: activeRefresh, expiresInSec: 3600 };
      },
      async fetchDelta({ accessToken }) {
        assert.equal(accessToken, 'rot-access-2');
        return { items: [], nextCursor: 'rot-cursor-1' };
      },
      async sendEmail() {
        return { messageId: 'rot-msg-1' };
      },
    },
  });

  const created = await api(USER.aoki, 'POST', '/sync/connections', {
    provider: 'google',
    accountEmail: 'aoki@rot.example',
    enabled: true,
    accessToken: 'rot-access-1',
    refreshToken: 'rot-refresh-1',
    tokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(created.status, 201);

  const [r1, r2] = await Promise.all([
    api(USER.aoki, 'POST', `/sync/connections/${created.body.id}/run`),
    api(USER.aoki, 'POST', `/sync/connections/${created.body.id}/run`),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(refreshCount, 1);

  const list = (await api(USER.aoki, 'GET', '/sync/connections')).body.items as any[];
  const conn = list.find((c) => c.id === created.body.id);
  assert.equal(conn.status, 'connected');
  assert.equal(conn.enabled, true);
});
