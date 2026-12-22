import { createAdaptorServer } from '@hono/node-server';
import type { Hono } from 'hono';

export type RunningServer = { url: string; port: number; close: () => Promise<void> };

export async function startServer(app: Hono<any>, host = '127.0.0.1'): Promise<RunningServer> {
  const server = createAdaptorServer({ fetch: app.fetch });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('test server did not expose a TCP port');
  return {
    url: 'http://' + host + ':' + addr.port,
    port: addr.port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); }),
  };
}

export function sessionCookieFrom(res: Response, name = 'rock_session'): string | undefined {
  for (const raw of res.headers.getSetCookie()) {
    const first = raw.split(';')[0];
    const i = first.indexOf('=');
    if (i > 0 && first.slice(0, i) === name) return first.slice(i + 1);
  }
  return undefined;
}

export function cookieHeader(token: string, name = 'rock_session'): string {
  return name + '=' + token;
}

export async function readJsonSafe(res: Response): Promise<any> {
  const text = await res.text();
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}
