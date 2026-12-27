// DNS-aware HTTP transport for provider API calls. Validates every DNS answer at connect time and pins the
// validated addresses in Node's lookup hook so a public hostname cannot resolve to loopback/private targets
// (including DNS-rebinding attempts between validation and connection).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isLoopbackHostname, normalizeHost } from './host-policy.ts';
import { isProduction } from './runtime-config.ts';

export class UnsafeProviderHostError extends Error {
  readonly code = 'unsafe_provider_host';
  constructor() { super('unsafe_provider_host'); this.name = 'UnsafeProviderHostError'; }
}
export class ResponseTooLargeError extends Error {
  readonly code = 'response_too_large';
  constructor() { super('response_too_large'); this.name = 'ResponseTooLargeError'; }
}
export class RedirectNotAllowedError extends Error {
  readonly code = 'redirect_not_allowed';
  readonly status: number;
  constructor(status: number) {
    super(`redirect_not_allowed:${status}`);
    this.name = 'RedirectNotAllowedError';
    this.status = status;
  }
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
    const lower = h.toLowerCase();
    if (lower === '::' || lower === '::1' || lower.startsWith('::ffff:')) return false;
    // Only globally routable unicast (2000::/3). This excludes loopback, ULA, link-local, NAT64 (64:ff9b::/96),
    // IPv4-compatible forms and site-local addresses; also reject special-use blocks inside 2000::/3.
    const groups = lower.split(':');
    const first = parseInt(groups[0] || '0', 16);
    if (!(first >= 0x2000 && first <= 0x3fff)) return false;
    if (first === 0x2002) return false; // 6to4 embeds IPv4 (often private)
    if (first === 0x2001) {
      const second = parseInt(groups[1] || '0', 16);
      if ([0x0000, 0x0002, 0x0db8].includes(second) || (second & 0xfff0) === 0x0010 || (second & 0xfff0) === 0x0020) return false; // Teredo, benchmarking, ORCHID/ORCHIDv2 ranges, documentation
    }
    if (first === 0x3fff && (parseInt(groups[1] || '0', 16) & 0xf000) === 0) return false; // 3fff::/20 documentation range
    return true;
  }
  return false;
}

export function hostAllowlistedForUrl(parsed: URL, allowedHosts: readonly string[]): boolean {
  const host = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const bare = normalizeHost(hostname);
  return allowedHosts.some((entry) => {
    const clean = entry.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!clean) return false;
    return clean === host || clean === hostname || clean === bare;
  });
}

export function gatewayHostAllowlistedForUrl(parsed: URL): boolean {
  const hosts = (process.env.ROCK_AI_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return hostAllowlistedForUrl(parsed, hosts);
}

export type SafeRequestPolicy = {
  /** Override allowed hosts (defaults to ROCK_AI_ALLOWED_HOSTS). */
  allowedHosts?: readonly string[];
  /** Permit explicit loopback literals without an allowlist entry (defaults to !isProduction()). */
  allowExplicitLoopback?: boolean;
  /** Destroy and reject 3xx responses immediately with RedirectNotAllowedError. */
  rejectRedirects?: boolean;
};

export type SafeRequestOptions = {
  method?: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs: number; maxBytes: number; signal?: AbortSignal;
  policy?: SafeRequestPolicy;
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
    const allowExplicitLoopback = options.policy?.allowExplicitLoopback ?? !isProduction();
    const allowlisted = options.policy?.allowedHosts !== undefined
      ? hostAllowlistedForUrl(parsed, options.policy.allowedHosts)
      : gatewayHostAllowlistedForUrl(parsed);
    const explicit = allowlisted || (allowExplicitLoopback && isLoopbackHostname(parsed.hostname));
    if (net.isIP(host) && !explicit && !isPublicAddress(host)) { reject(new UnsafeProviderHostError()); return; }
    if ((host === 'localhost' || host.endsWith('.localhost')) && !explicit) { reject(new UnsafeProviderHostError()); return; }
    const lookupImpl = options.lookupImpl ?? dns.lookup;
    const guardedLookup = (hostname: string, lookupOptions: any, callback: (err: NodeJS.ErrnoException | null, address?: any, family?: any) => void) => {
      const normalized = normalizeHost(hostname);
      if (explicit || (allowExplicitLoopback && isLoopbackHostname(normalized))) {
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
        if (options.policy?.rejectRedirects && status >= 300 && status < 400) {
          fail(new RedirectNotAllowedError(status));
          res.destroy();
          req.destroy();
          return;
        }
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
