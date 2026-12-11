// The browser bridge route: /__browser/ skips Basic Auth and reaches the dsh-browser plugin's
// socket, which does its own authentication. Everything else still needs the login.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { loadConfig } from '../lib/config.js';
import { createProxyServer } from '../lib/proxy.js';
import { close, listen } from './stand-ins.js';

const dir = mkdtempSync(path.join(tmpdir(), 'dshxd-browser-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const socketPath = path.join(dir, 'browser.sock');
let proxy;
let port;
let bridge;
const seen = [];

before(async () => {
  // A stand-in for the plugin's bridge: it echoes what reached it.
  bridge = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null, body });
      if (req.url === '/__browser/slow') return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"commands":[]}'); }, 300);
      res.writeHead(200, { 'content-type': 'application/json', 'x-from': 'bridge' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => bridge.listen(socketPath, resolve));
  const config = loadConfig({ PROXY_USERNAME: 'admin', PROXY_PASSWORD: 'secret', DSH_BROWSER_SOCKET: socketPath });
  const upstream = { forwardRequest: (req, res) => { res.writeHead(200); res.end('dsh'); }, forwardUpgrade: () => {} };
  proxy = createProxyServer({ config, upstream, token: null, browserSocket: config.browserSocket });
  port = await listen(proxy.server);
});
after(() => { close(proxy.server); bridge.close(); });

function call(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { connection: 'close', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the browser bridge is reachable without the Basic Auth login', async () => {
  const answer = await call('POST', '/__browser/result', { headers: { authorization: 'Bearer abc', 'content-type': 'application/json' }, body: '{"id":"1","ok":true}' });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers['x-from'], 'bridge');
  assert.deepEqual(seen.at(-1), { method: 'POST', url: '/__browser/result', authorization: 'Bearer abc', body: '{"id":"1","ok":true}' });
});

test('everything else still needs the login', async () => {
  assert.equal((await call('GET', '/')).status, 401);
  assert.equal((await call('GET', '/__admin/')).status, 401);
  assert.equal((await call('GET', '/__browserx')).status, 401, 'only the exact prefix is open');
  const login = `Basic ${Buffer.from('admin:secret').toString('base64')}`;
  assert.equal((await call('GET', '/', { headers: { authorization: login } })).text, 'dsh');
});

test('a long poll waits for the bridge', async () => {
  const started = Date.now();
  const answer = await call('GET', '/__browser/slow');
  assert.equal(answer.text, '{"commands":[]}');
  assert.ok(Date.now() - started >= 250);
});

test('with nothing listening, the route answers 503', async () => {
  const config = loadConfig({ PROXY_USERNAME: 'admin', PROXY_PASSWORD: 'secret' });
  const lonely = createProxyServer({ config, upstream: {}, token: null, browserSocket: path.join(dir, 'none.sock') });
  const lonelyPort = await listen(lonely.server);
  const answer = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: lonelyPort, path: '/__browser/hello', headers: { connection: 'close' } }, (res) => {
    let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text }));
  }));
  close(lonely.server);
  assert.equal(answer.status, 503);
  assert.match(answer.text, /not running on this Harness/);
  assert.equal(loadConfig({}).browserSocket, '/run/dshxd/browser.sock');
  assert.equal(loadConfig({ DSH_BROWSER_SOCKET: '' }).browserSocket, '');
});
