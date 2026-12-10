import { timingSafeEqual } from 'node:crypto';
import { pathnameOf } from './http.js';

// Served without credentials. A browser fetches the icons and the manifest without an
// Authorization header, they hold nothing sensitive, and the health probe has none to send.
export const PUBLIC_PATHS = new Set([
  '/manifest.webmanifest',
  '/favicon.svg',
  '/favicon-dark.svg',
  '/favicon.ico',
  '/apple-touch-icon.png',
  '/__health',
]);

function equal(a, b) {
  if (a.length === 0 || b.length === 0) return false;
  // The first comparison only burns time. Comparing buffers of different lengths would reveal the
  // length, so the answer comes from the second one, between two buffers of the same length.
  return timingSafeEqual(a, a) && a.length === b.length && timingSafeEqual(a, b);
}

/**
 * HTTP Basic Auth for everything the proxy serves, WebSockets included. It stays off until both
 * a username and a password are set.
 */
export function createBasicAuth({ username, password, realm = 'dshxd' }) {
  // Credentials are compared as one "username:password" buffer, so a wrong password costs the
  // same as a wrong username.
  const expected = Buffer.from(`${username}:${password}`);
  const challenge = `Basic realm="${realm}", charset="UTF-8"`;

  return {
    enabled: Boolean(username && password),
    challenge,
    /** Whether the request may go through. Always true while auth is off. */
    allows(req) {
      if (!username || !password) return true;
      if (PUBLIC_PATHS.has(pathnameOf(req.url || '/'))) return true;
      const match = /^Basic\s+([A-Za-z0-9+/]*={0,2})\s*$/i.exec(req.headers.authorization || '');
      if (!match) return false;
      return equal(Buffer.from(Buffer.from(match[1], 'base64').toString('utf8')), expected);
    },
  };
}
