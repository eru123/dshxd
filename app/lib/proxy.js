import http from 'node:http';
import { createBasicAuth } from './auth.js';
import { rejectUnauthorized, rejectUpgrade } from './http.js';

/**
 * The LAN-facing server. Each request passes Basic Auth, goes to `route` when it has something
 * to say about it, and is carried to dsh otherwise. WebSocket upgrades pass the same auth check.
 *
 * `route(req, res)` returns true when it has answered the request itself.
 */
export function createProxyServer({ config, upstream, token, route = null }) {
  const auth = createBasicAuth(config);

  const server = http.createServer((req, res) => {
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
