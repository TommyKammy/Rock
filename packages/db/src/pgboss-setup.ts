// Owner-only pg-boss schema & queue bootstrap (ADR-0004).
// Always runs during db:setup / db:migrate with the owner connection, never in the HTTP runtime.
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { APP_ROLE, dbUrl } from './index.ts';

export const ROCK_JOB_SCHEMA = 'pgboss';
export const ROCK_JOB_QUEUES = [
  'rock.outbox.dispatch',
  'rock.webhook.deliver',
  'rock.notification.send',
] as const;
export type RockJobQueue = (typeof ROCK_JOB_QUEUES)[number];

/**
 * Installs/migrates the pg-boss schema using the owner role, creates Rock's fixed job queues,
 * and grants least-privilege DML/EXECUTE permissions to rock_app (no DDL / ownership).
 */
export async function ensurePgBossSchema(dbName: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(APP_ROLE)) throw new Error('invalid app role name');
  const boss = new PgBoss({
    connectionString: dbUrl(dbName),
    schema: ROCK_JOB_SCHEMA,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
    persistQueueStats: false,
    max: 2,
  });
  boss.on('error', () => {
    // Propagate via awaited lifecycle calls instead of unhandled EventEmitter errors.
  });
  await boss.start();
  try {
    for (const queue of ROCK_JOB_QUEUES) {
      await boss.createQueue(queue, { policy: 'exclusive' });
    }
  } finally {
    await boss.stop({ graceful: false });
  }

  const client = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
  await client.connect();
  try {
    await client.query(`grant usage on schema "${ROCK_JOB_SCHEMA}" to "${APP_ROLE}"`);
    await client.query(`grant select, insert, update, delete on all tables in schema "${ROCK_JOB_SCHEMA}" to "${APP_ROLE}"`);
    await client.query(`grant usage, select on all sequences in schema "${ROCK_JOB_SCHEMA}" to "${APP_ROLE}"`);
    await client.query(`grant execute on all functions in schema "${ROCK_JOB_SCHEMA}" to "${APP_ROLE}"`);
  } finally {
    await client.end();
  }
}
