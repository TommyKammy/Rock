import type { Context } from 'hono';

// Browser UI CSP: strictly forbids 'unsafe-inline' and 'unsafe-eval' in script-src (CCS v1.0 C-02e).
// Allows HTTPS remote images so Nobita document images continue to render while blocking cleartext HTTP mixed content.
export const ROCK_WEB_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

// Strict API CSP for non-HTML JSON/file responses.
export const ROCK_API_CSP = [
  "default-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function applySecurityHeaders(c: Context, csp: string): void {
  if (!c.res.headers.has('Content-Security-Policy')) {
    c.res.headers.set('Content-Security-Policy', csp);
  }
  if (!c.res.headers.has('X-Content-Type-Options')) {
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
  }
  if (!c.res.headers.has('X-Frame-Options')) {
    c.res.headers.set('X-Frame-Options', 'DENY');
  }
  if (!c.res.headers.has('Referrer-Policy')) {
    c.res.headers.set('Referrer-Policy', 'no-referrer');
  }
}
