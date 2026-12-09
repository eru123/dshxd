import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { serveHealth } from '../lib/http.js';
import { close, freePort, listen } from './stand-ins.js';

// The image's HEALTHCHECK runs the script the way the container engine does: node and the file.
const script = fileURLToPath(new URL('../healthcheck.js', import.meta.url));

function check(port) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PROXY_PORT: String(port) },
    stdio: 'ignore',
  });
  return once(child, 'exit').then(([code]) => code);
}

async function serving(handler) {
  const server = createServer(handler);
  const port = await listen(server);
  return { port, stop: () => close(server) };
}

test('the health check exits 0 while /__health is answered', async (t) => {
  const proxy = await serving((req, res) => serveHealth(res, { dsh: 'ready' }, true));
  t.after(proxy.stop);
  assert.equal(await check(proxy.port), 0);
});

test('the health check exits 1 when the proxy says it is not ready', async (t) => {
  const proxy = await serving((req, res) => serveHealth(res, { reason: 'dsh is starting' }, false));
  t.after(proxy.stop);
  assert.equal(await check(proxy.port), 1);
});

test('the health check exits 1 when nothing listens on the proxy port', async () => {
  assert.equal(await check(await freePort()), 1);
});
