import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';

// Placeholder mount point. The feature module fills this in.
export function mountForecast(app: Hono<AppEnv>, db: Db): void {
  void app; void db;
}
