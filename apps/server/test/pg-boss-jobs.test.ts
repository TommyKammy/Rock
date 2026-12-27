import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { appDbUrl, openDb } from '@rock/db';
import { ROCK_JOB_QUEUES, ROCK_JOB_SCHEMA } from '@rock/db/pgboss-setup';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { registerNotificationJobHandler, startJobRunner } from '../src/jobs.ts';

const DB = 'rock_mvp_test_pgboss_jobs';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
});

after(async () => {
  registerNotificationJobHandler(async () => ({ processed: 0 }));
  await db.close();
});

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('setup() bootstraps pgboss schema and queues owned by migration role, with least-privilege rock_app grants', async () => {
  const queues = (await db.read((q) => q(`select name from "${ROCK_JOB_SCHEMA}".queue order by name`))).rows.map((r) => r.name);
  for (const qName of ROCK_JOB_QUEUES) {
    assert.ok(queues.includes(qName), `missing queue ${qName}`);
  }
  const owner = (await db.read((q) => q(`select tableowner from pg_tables where schemaname = $1 and tablename = 'queue'`, [ROCK_JOB_SCHEMA]))).rows[0]?.tableowner;
  assert.notEqual(owner, 'rock_app');
});

test('startJobRunner runs under rock_app (migrate=false), executes outbox/notification jobs, and deduplicates via singletonKey', async () => {
  let notificationCalls = 0;
  registerNotificationJobHandler(async (_db, limit) => {
    notificationCalls += 1;
    assert.ok(limit >= 1);
    return { processed: 0 };
  });

  // Seed one outbox event for task.created so dispatchOutbox creates an in-app notification.
  const taskId = randomUUID();
  await db.write(async (q) => {
    await q(
      "insert into rock.task (id, tenant_id, title, kind, status, assignee_id, created_by) values ($1, $2, 'pg-boss test task', 'todo', 'open', $3, $4)",
      [taskId, TENANT, USER.aoki, USER.east],
    );
    await q(
      "insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload) values ($1, 'task.created', 'task', $2, '{}'::jsonb)",
      [TENANT, taskId],
    );
  });

  const runner = await startJobRunner(db.app!, {
    connectionString: appDbUrl(DB),
    scheduleTicks: false,
    supervise: false,
  });
  try {
    // Verify DDL is impossible under the runtime role.
    await assert.rejects(
      () => db.app!.write((q) => q(`create table "${ROCK_JOB_SCHEMA}".should_fail (id int)`)),
      (err: any) => err?.code === '42501',
    );

    // Pause the queue briefly to deterministically verify exclusive singletonKey deduplication.
    await runner.boss.pauseQueue('rock.outbox.dispatch');
    const first = await runner.enqueue('rock.outbox.dispatch', { limit: 50 }, { singletonKey: 'test-dedupe-key' });
    const dup = await runner.enqueue('rock.outbox.dispatch', { limit: 50 }, { singletonKey: 'test-dedupe-key' });
    assert.ok(first, 'expected first job id');
    assert.equal(dup, null, 'expected duplicate singletonKey job to be deduplicated');
    await runner.boss.resumeQueue('rock.outbox.dispatch');

    await waitFor(async () => {
      const processed = (await db.read((q) => q(
        "select count(*)::int as n from rock.outbox_event where tenant_id = $1 and aggregate_id = $2 and processed_at is not null",
        [TENANT, taskId],
      ))).rows[0].n;
      const notif = (await db.read((q) => q(
        "select count(*)::int as n from rock.notification where tenant_id = $1 and user_id = $2 and link_id = $3",
        [TENANT, USER.aoki, taskId],
      ))).rows[0].n;
      return processed === 1 && notif === 1 && notificationCalls >= 1;
    }, 'pg-boss outbox + chained notification delivery');
  } finally {
    await runner.stop();
  }
});
