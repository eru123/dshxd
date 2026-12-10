// The control socket: a Unix socket inside the container where the console takes requests from
// dsh and its shell. dsh-reload asks for restarts through it, and the dshxd command uses it.
// Nothing outside the container can reach it, and only root can open it.
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Listens on `socketPath` and hands each request to `handler(req, res)`. Resolves to a function
 * that closes the socket. A stale socket file from an earlier run is removed first.
 */
export function listenControl({ socketPath, handler, log }) {
  const directory = path.dirname(socketPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(socketPath)) {
    if (!statSync(socketPath).isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
    rmSync(socketPath);
  }
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error.message }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      log?.info(`control socket at ${socketPath}`);
      resolve(() => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }));
    });
  });
}

/** One request to the control socket. Resolves to { status, body }. */
export function controlRequest(socketPath, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath,
      method,
      path: pathname,
      headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { ok: false, error: text || `status ${res.statusCode}` };
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
