import http from 'node:http';
import { createBasicAuth } from './auth.js';
import { rejectUnauthorized, rejectUpgrade } from './http.js';

// The browser bridge's prefix. Requests under it skip Basic Auth and go to the dsh-browser
// plugin's socket, which accepts only its own paired tokens.
export const BROWSER_PREFIX = '/__browser/';

/**
 * Carries one request to the browser bridge's Unix socket and its answer back. Answers 503 when
 * nothing listens there (dsh is down, or the dsh-browser plugin is not loaded).
 */
export function forwardToSocket(req, res, socketPath) {
  const headers = { ...req.headers };
  delete headers.host;
  const upstream = http.request({ socketPath, method: req.method, path: req.url, headers }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) return res.destroy();
    const body = JSON.stringify({ error: 'Browser control is not running on this Harness right now. dsh may be restarting.' });
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'Retry-After': '5' });
    res.end(body);
  });
  // A browser that goes away while waiting for commands ends the bridge's request too.
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

/**
 * The LAN-facing server. Each request passes Basic Auth, goes to `route` when it has something
 * to say about it, and is carried to dsh otherwise. WebSocket upgrades pass the same auth check.
 * The one exception is the browser bridge (`browserSocket`, under /__browser/), which does its
 * own authentication.
 *
 * `route(req, res)` returns true when it has answered the request itself.
 */
export function createProxyServer({ config, upstream, token, route = null, browserSocket = '' }) {
  const auth = createBasicAuth(config);

  const server = http.createServer((req, res) => {
    if (browserSocket && (req.url ?? '').startsWith(BROWSER_PREFIX)) return forwardToSocket(req, res, browserSocket);
    if (!auth.allows(req)) return rejectUnauthorized(res, auth.challenge);

    (async () => {
      if (route && (await route(req, res))) return;
      upstream.forwardRequest(req, res, { token });
    })().catch((error) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`500 Internal Server Error: ${error.message}`);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    if (!auth.allows(req)) return rejectUpgrade(socket, auth.challenge);
    upstream.forwardUpgrade(req, socket, head);
  });

  return { server, auth };
}
