import type { Db, Q } from '@rock/db';
import { HttpError } from './access.ts';
import { logServerError, newErrorId } from './error-response.ts';

export const LOCK_CONFLICT_CODE = 'LOCK_CONFLICT';
export const LOCK_CONFLICT_MESSAGE = 'ほかの処理と重なりました。もう一度お試しください。';

/** Returns '40P01' (deadlock_detected) or '55P03' (lock_not_available), never '57014' (query_canceled). */
export function isLockConflictPgError(err: unknown): '40P01' | '55P03' | null {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === '40P01' || code === '55P03') return code;
  return null;
}

/** Converts PostgreSQL deadlock/lock-timeout errors to 409 LOCK_CONFLICT while logging the original SQLSTATE and matching errorId. */
export function convertLockConflictError(err: unknown, context: string): never {
  const sqlState = isLockConflictPgError(err);
  if (sqlState) {
    const errorId = newErrorId();
    logServerError(errorId, context, err, { status: 409, code: LOCK_CONFLICT_CODE, sqlState });
    const httpErr = new HttpError(409, LOCK_CONFLICT_MESSAGE, LOCK_CONFLICT_CODE);
    httpErr.errorId = errorId;
    throw httpErr;
  }
  throw err;
}

/** Runs a single business write transaction and converts 40P01/55P03 into 409 LOCK_CONFLICT. */
export async function runWriteWithLockConflict<T>(db: Db, context: string, fn: (q: Q) => Promise<T>): Promise<T> {
  try {
    return await db.write(fn);
  } catch (err) {
    convertLockConflictError(err, context);
  }
}

/**
 * Returns a Db wrapper that converts 40P01/55P03 to 409 LOCK_CONFLICT on ONLY the first db.write call
 * (so subsequent denial-audit writes inside writeWithDeniedAudit and any db.read calls are never converted).
 */
export function withLockConflictDb(db: Db, context: string): Db {
  let consumed = false;
  return {
    ...db,
    write: async <T>(fn: (q: Q) => Promise<T>): Promise<T> => {
      if (consumed) return db.write(fn);
      consumed = true;
      return runWriteWithLockConflict(db, context, fn);
    },
  };
}
