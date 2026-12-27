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
    supervise: true,
  });
  try {
    // Verify DDL and privileged pgboss management operations are denied under rock_app.
    await assert.rejects(
      () => db.app!.write((q) => q(`create table "${ROCK_JOB_SCHEMA}".should_fail (id int)`)),
      (err: any) => err?.code === '42501',
    );
    await assert.rejects(
      () => db.app!.write((q) => q(`update "${ROCK_JOB_SCHEMA}".version set version = version`)),
      (err: any) => err?.code === '42501',
    );
    await assert.rejects(
      () => db.app!.write((q) => q(`delete from "${ROCK_JOB_SCHEMA}".queue where name = 'rock.outbox.dispatch'`)),
      (err: any) => err?.code === '42501',
    );
    await assert.rejects(
      () => db.app!.write((q) => q(`select "${ROCK_JOB_SCHEMA}".create_queue('evil.queue', '{}'::jsonb)`)),
      (err: any) => err?.code === '42501',
    );
    const fnPrivs = (await db.read((q) => q(
      `select has_function_privilege('rock_app', '${ROCK_JOB_SCHEMA}.job_now()', 'execute') as job_now,
              has_function_privilege('rock_app', '${ROCK_JOB_SCHEMA}.create_queue(text, jsonb)', 'execute') as create_queue`,
    ))).rows[0];
    assert.deepEqual(fnPrivs, { job_now: true, create_queue: false });

    const unusedWritePrivs = (await db.read((q) => q(
      `select tbl,
              has_table_privilege('rock_app', '${ROCK_JOB_SCHEMA}.' || tbl, 'insert') as ins,
              has_table_privilege('rock_app', '${ROCK_JOB_SCHEMA}.' || tbl, 'update') as upd,
              has_table_privilege('rock_app', '${ROCK_JOB_SCHEMA}.' || tbl, 'delete') as del
         from unnest(array['schedule','subscription','bam']) as tbl
        order by tbl`,
    ))).rows;
    assert.deepEqual(unusedWritePrivs, [
      { tbl: 'bam', ins: false, upd: false, del: false },
      { tbl: 'schedule', ins: false, upd: false, del: false },
      { tbl: 'subscription', ins: false, upd: false, del: false },
    ]);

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

    // Verify supervisor running under rock_app recovers an expired active job so exclusive singletonKey never deadlocks.
    const recoveryKey = 'test-recovery-key';
    await runner.boss.pauseQueue('rock.webhook.deliver');
    const stuckId = await runner.enqueue('rock.webhook.deliver', { limit: 1 }, { singletonKey: recoveryKey, expireInSeconds: 1, retryLimit: 0 });
    assert.ok(stuckId);
    await db.write((q) => q(
      `update "${ROCK_JOB_SCHEMA}".job_common set state = 'active', started_on = now() - interval '10 seconds' where id = $1`,
      [stuckId],
    ));
    await runner.boss.supervise('rock.webhook.deliver');
    const recoveredState = (await db.read((q) => q(
      `select state from "${ROCK_JOB_SCHEMA}".job_common where id = $1`,
      [stuckId],
    ))).rows[0]?.state;
    assert.equal(recoveredState, 'failed', 'supervisor should expire stuck active job under rock_app');
    const nextAfterRecovery = await runner.enqueue('rock.webhook.deliver', { limit: 1 }, { singletonKey: recoveryKey });
    assert.ok(nextAfterRecovery, 'new job with same singletonKey must succeed after supervisor expires stuck job');
    await runner.boss.resumeQueue('rock.webhook.deliver');
  } finally {
    await runner.stop();
  }
});
