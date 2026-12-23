/** Shared destination-host classification for outbound Rock requests (AI gateway and webhooks). */

export function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return h === 'localhost' || h === '::1' || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(h);
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

/** True for loopback, private, link-local, CGNAT, single-label internal names and IPv4-mapped private IPv6. */
export function isPrivateHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab][0-9a-f]?:/.test(h) || /^f[cd][0-9a-f]{0,2}:/.test(h)) return true;
    const mapped = /^::ffff:(.+)$/.exec(h);
    if (mapped) {
      const rest = mapped[1];
      if (rest.includes('.')) return isPrivateHostname(rest);
      const parts = rest.split(':');
      if (parts.length === 2) {
        const hi = Number.parseInt(parts[0], 16); const lo = Number.parseInt(parts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
          return isPrivateHostname([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'));
        }
      }
    }
    return false;
  }
  // A bare hostname without a dot is an internal/single-label destination (for example https://litellm).
  if (!h.includes('.')) return true;
  const ip = parseIpv4(h);
  if (!ip) return false;
  const [a, b] = ip;
  return a === 10 || a === 127 || a === 0 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
