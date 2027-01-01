import type { Context } from 'hono';
import { HttpError } from './access.ts';

/** Reads a JSON request body, turning malformed input into a clean 400. */
export async function readJson(c: Context): Promise<unknown> {
  try {
    const body = await c.req.json();
    c.set('parsedBody', body);
    return body;
  } catch { throw new HttpError(400, '入力を読み取れません。'); }
}

/** Reads an optional JSON request body. Empty/whitespace-only bodies resolve to `{}`; malformed JSON returns 400. */
export async function readOptionalJson(c: Context): Promise<unknown> {
  try {
    const raw = await c.req.text();
    if (!raw.trim()) {
      c.set('parsedBody', {});
      return {};
    }
    const body = JSON.parse(raw);
    c.set('parsedBody', body);
    return body;
  } catch { throw new HttpError(400, '入力を読み取れません。'); }
}

/** Rejects a malformed UUID with 404, keeping invisible and missing records indistinguishable. */
export function requireId(v: string, message: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw new HttpError(404, message);
  return v.toLowerCase();
}
