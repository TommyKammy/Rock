// DNS-aware HTTP transport for provider API calls. Validates every DNS answer at connect time and pins the
// validated addresses in Node's lookup hook so a public hostname cannot resolve to loopback/private targets
// (including DNS-rebinding attempts between validation and connection).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isLoopbackHostname, normalizeHost } from './host-policy.ts';

export class UnsafeProviderHostError extends Error {
  readonly code = 'unsafe_provider_host';
  constructor() { super('unsafe_provider_host'); this.name = 'UnsafeProviderHostError'; }
}
export class ResponseTooLargeError extends Error {
  readonly code = 'response_too_large';
  constructor() { super('response_too_large'); this.name = 'ResponseTooLargeError'; }
}

/** True only for globally routable unicast addresses. Rejects loopback, private, link-local, CGNAT, multicast and reserved ranges. */
export function isPublicAddress(address: string): boolean {
  const h = normalizeHost(address);
  if (net.isIPv4(h)) {
    const parts = h.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && ((b === 18 || b === 19) || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (net.isIPv6(h)) {
    if (h === '::' || h === '::1' || h.startsWith('::ffff:')) return false;
    if (/^fe[89ab][0-9a-f]?:/.test(h) || /^f[cd][0-9a-f]{0,2}:/.test(h) || /^ff/.test(h)) return false;
    if (/^2001:db8(?::|$)/.test(h)) return false;
    return true;
  }
  return false;
}

export function gatewayHostAllowlistedForUrl(parsed: URL): boolean {
  const hosts = (process.env.ROCK_AI_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const host = parsed.host.toLowerCase(); const hostname = parsed.hostname.toLowerCase(); const bare = normalizeHost(hostname);
  return hosts.some((entry) => { const clean = entry.replace(/^\[|\]$/g, ''); return clean === host || clean === hostname || clean === bare; });
}

function isExplicitlyAllowedUrl(parsed: URL): boolean {
  if (gatewayHostAllowlistedForUrl(parsed)) return true;
  // Explicit loopback targets are permitted by the URL policy (development/local gateways). Hostnames resolving to loopback are NOT allowed.
  return isLoopbackHostname(parsed.hostname);
}

export type SafeRequestOptions = {
  method?: string; headers?: Record<string, string>; body?: string; timeoutMs: number; maxBytes: number; signal?: AbortSignal;
  /** Test seam only: override DNS lookup. Production calls use dns.lookup. */
  lookupImpl?: typeof dns.lookup;
};
export type SafeResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

export function safeRequest(urlString: string, options: SafeRequestOptions): Promise<SafeResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try { parsed = new URL(urlString); } catch { reject(new Error('invalid_url')); return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { reject(new Error('invalid_protocol')); return; }
    const host = normalizeHost(parsed.hostname);
    const explicit = isExplicitlyAllowedUrl(parsed);
    if (net.isIP(host) && !explicit && !isPublicAddress(host)) { reject(new UnsafeProviderHostError()); return; }
    if (host === 'localhost' && !explicit) { reject(new UnsafeProviderHostError()); return; }
    const lookupImpl = options.lookupImpl ?? dns.lookup;
    const guardedLookup = (hostname: string, lookupOptions: any, callback: (err: NodeJS.ErrnoException | null, address?: any, family?: any) => void) => {
      const normalized = normalizeHost(hostname);
      if (explicit || isLoopbackHostname(normalized)) {
        lookupImpl(hostname, lookupOptions as any, callback as any);
        return;
      }
      lookupImpl(hostname, { ...lookupOptions, all: true, verbatim: true }, (err: NodeJS.ErrnoException | null, addresses: any) => {
        if (err) { callback(err); return; }
        const list = Array.isArray(addresses) ? addresses : (addresses ? [addresses] : []);
        if (!list.length || list.some((entry: any) => !entry || typeof entry.address !== 'string' || !isPublicAddress(entry.address))) { callback(new UnsafeProviderHostError() as unknown as NodeJS.ErrnoException); return; }
        if (lookupOptions && lookupOptions.all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
      });
    };
    let settled = false; let timer: NodeJS.Timeout | null = null;
    const cleanup = () => { if (timer) clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); };
    const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); reject(error); };
    const succeed = (response: SafeResponse) => { if (settled) return; settled = true; cleanup(); resolve(response); };
    const transport = parsed.protocol === 'https:' ? https : http;
    let req: http.ClientRequest;
    try {
      req = transport.request(parsed, { method: options.method ?? 'GET', headers: options.headers, lookup: guardedLookup as any }, (res) => {
        const chunks: Buffer[] = []; let total = 0; const status = res.statusCode ?? 0;
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += buf.length;
          if (total > options.maxBytes) { fail(new ResponseTooLargeError()); req.destroy(); res.destroy(); return; }
          chunks.push(buf);
        });
        res.on('end', () => { succeed({ status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }); });
        res.on('error', (error) => fail(error));
      });
    } catch (error) { fail(error as Error); return; }
    const onAbort = () => { if (settled) return; fail(Object.assign(new Error('aborted'), { name: 'AbortError' })); req.destroy(); };
    if (options.signal?.aborted) { onAbort(); return; }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { if (settled) return; fail(Object.assign(new Error('timeout'), { name: 'AbortError' })); req.destroy(); }, options.timeoutMs);
    req.on('error', (error) => fail(error));
    req.end(options.body);
  });
}
