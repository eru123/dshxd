// Drives the real proxy against a stand-in for dsh that answers the way dsh 0.2.2 does: 401 until
// a launch token is exchanged for a session cookie, gzipped pages and scripts, and a WebSocket
// that only an authenticated browser may open.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import http from 'node:http';
import zlib from 'node:zlib';
import { createLaunchToken } from '../lib/launch-token.js';
import { createProxyServer } from '../lib/proxy.js';
import { createUpstream, isDocumentRequest } from '../lib/upstream.js';
import { LOOPBACK_CHECK } from '../lib/transforms.js';

const TOKEN = 'Y6qxXSYaBrQ1ljaGAjCkv7qk0V6Wt0usKNcIkKqLVz4';
// Longer than the 5 seconds Node's pooled sockets are given, to show live streams are not cut.
const PAUSE_MS = 5600;
const SESSION = 'dsh-auth-test=v1.session';
const COOKIE = SESSION.split(';')[0];
const PAGE = '<!doctype html>\n<html lang="en">\n  <head><base href="./"><script>app()</script></head><body>dsh</body></html>';
const SCRIPT = `const c={isLoopback:transport?.ownsHost===true||${LOOPBACK_CHECK}};`;

function gzip(res, status, type, text) {
  const body = zlib.gzipSync(Buffer.from(text));
  res.writeHead(status, { 'content-type': type, 'content-encoding': 'gzip', 'content-length': body.length, 'cache-control': 'no-cache' });
  res.end(body);
}

function startFakeDsh() {
  const seen = [];
  // The connections on the stand-in's side that were upgraded to a WebSocket.
  const tunnels = new Set();
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    const url = new URL(req.url, 'http://dsh');

    if (url.pathname === '/' && url.searchParams.get('token') === TOKEN) {
      res.writeHead(303, { location: './', 'set-cookie': `${SESSION}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`, 'cache-control': 'no-store' });
      return res.end();
    }
    if (req.headers.cookie !== COOKIE) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('unauthorized');
    }
    if (req.method === 'HEAD' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end();
    }
    switch (url.pathname) {
      case '/':
        return gzip(res, 200, 'text/html; charset=utf-8', PAGE);
      case '/app.js':
        return gzip(res, 200, 'text/javascript; charset=utf-8', SCRIPT);
      case '/plain.js':
        return gzip(res, 200, 'text/javascript; charset=utf-8', 'const untouched = true;');
      case '/echo': {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString() }));
        });
        return undefined;
      }
      case '/stream':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: 1\n\n');
        setTimeout(() => res.end('data: 2\n\n'), 60);
        return undefined;
      case '/slow':
        // Quiet for longer than a pooled socket's idle timeout, like a model taking its time.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('first\n');
        setTimeout(() => res.end('second\n'), PAUSE_MS);
        return undefined;
      default:
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
    }
  });

  // A WebSocket echo server that admits a request only with the session cookie. Like a stubborn
  // real server, it does not react when the other end stops reading.
  server.on('upgrade', (req, socket) => {
    // The proxy may give up on an answer midway; that resets this socket.
    socket.on('error', () => {});
    if (req.headers.cookie !== COOKIE) {
      if (req.url.endsWith('?huge')) {
        const noise = 'x'.repeat(200_000);
        socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${noise.length}\r\nConnection: close\r\n\r\n${noise}`);
        return;
      }
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nContent-Length: 12\r\nConnection: close\r\n\r\nunauthorized');
      return;
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (data) => socket.write(data));
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen, tunnels }));
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// One socket per request: a test that fails midway must not leave a connection for the next one.
const once = new http.Agent({ keepAlive: false });

function close(server) {
  server.close();
  server.closeAllConnections();
}

async function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), message);
}

/** One raw HTTP request; nothing is decompressed or followed. */
function request(port, { method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: once });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** One WebSocket opening handshake. Resolves with the 101 socket or with the refusal. */
function upgrade(port, path, headers) {
  return new Promise((resolve, reject) => {
    const key = Buffer.from(Array.from({ length: 16 }, (_, i) => i)).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      agent: once,
      headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': key },
    });
    req.on('upgrade', (res, socket) => resolve({ status: 101, headers: res.headers, socket }));
    req.on('response', async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
    });
    req.on('error', reject);
    req.end();
  });
}

const gunzip = (body) => zlib.gunzipSync(body).toString();
const basic = (credentials) => `Basic ${Buffer.from(credentials).toString('base64')}`;

let dsh;
let proxy;
let proxyPort;
const accepted = new Set();
const credentials = { authorization: basic('alice:s3cret') };

before(async () => {
  dsh = await startFakeDsh();
  const token = createLaunchToken();
  token.readFromLine(`dsh web: http://127.0.0.1:3079/?token=${TOKEN}`);
  const upstream = createUpstream({ port: dsh.port, halfCloseGraceMs: 100 });
  proxy = createProxyServer({
    config: { username: 'alice', password: 's3cret' },
    upstream,
    token,
  });
  proxyPort = await listen(proxy.server);
  // Every connection the proxy accepted, to check what it does with them afterwards.
  proxy.server.on('connection', (socket) => {
    accepted.add(socket);
    socket.on('close', () => accepted.delete(socket));
  });
});

after(() => {
  close(proxy.server);
  close(dsh.server);
  once.destroy();
});

test('requests without credentials are refused with a challenge', async () => {
  const res = await request(proxyPort, { path: '/' });
  assert.equal(res.status, 401);
  assert.equal(res.headers['www-authenticate'], 'Basic realm="dshxd", charset="UTF-8"');
  const wrong = await request(proxyPort, { path: '/', headers: { authorization: basic('alice:nope') } });
  assert.equal(wrong.status, 401);
  assert.equal(dsh.seen.length, 0, 'nothing reached dsh');
});

test('the manifest and the icons pass without credentials', async () => {
  const res = await request(proxyPort, { path: '/favicon.svg' });
  assert.equal(res.status, 401, 'reached the stand-in, which refuses it for lack of a session');
  assert.equal(dsh.seen.at(-1).url, '/favicon.svg');
});

test('a first visit to the page is handed a session, and the token stays inside', async () => {
  const res = await request(proxyPort, { path: '/', headers: { ...credentials, 'accept-encoding': 'gzip' } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, './');
  assert.deepEqual(res.headers['set-cookie'], [`${SESSION}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`]);
  assert.equal(res.body.length, 0);

  const handshake = dsh.seen.at(-1);
  assert.equal(handshake.method, 'GET');
  assert.equal(handshake.url, `/?token=${TOKEN}`);
  assert.equal(handshake.headers.host, `127.0.0.1:${dsh.port}`, 'Host names the listener');
  assert.equal(handshake.headers.cookie, undefined, 'an old cookie would be refused before the token is read');
});

test('a visit without a token relays the 401', async () => {
  const upstream = createUpstream({ port: dsh.port });
  const bare = createProxyServer({ config: {}, upstream, token: createLaunchToken() });
  const port = await listen(bare.server);
  try {
    const res = await request(port, { path: '/' });
    assert.equal(res.status, 401);
    assert.equal(res.body.toString(), 'unauthorized');
  } finally {
    close(bare.server);
  }
});

test('an authenticated page is served gzipped with the polyfill injected', async () => {
  const res = await request(proxyPort, { path: '/', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.match(res.headers['content-type'], /text\/html/);

  const html = gunzip(res.body);
  assert.ok(html.includes('crypto.randomUUID'), 'polyfill injected');
  assert.ok(html.indexOf('<script>(function(){if(typeof crypto') < html.indexOf('<script>app()</script>'), 'polyfill runs before the app');
  assert.ok(html.endsWith('<body>dsh</body></html>'));
});

test('the page and /index.html count as document requests, other paths do not', () => {
  const is = (method, url) => isDocumentRequest({ method, url });
  assert.equal(is('GET', '/'), true);
  assert.equal(is('GET', '/?x=1'), true);
  assert.equal(is('GET', '/index.html'), true);
  assert.equal(is('POST', '/'), false);
  assert.equal(is('GET', '/api/session'), false);
  assert.equal(is('GET', '/assets/index.html'), false);
});

test('a script carrying the loopback check is unlocked and still gzipped', async () => {
  const res = await request(proxyPort, { path: '/app.js', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.equal(gunzip(res.body), 'const c={isLoopback:transport?.ownsHost===true||true};');
});

test('a script without the check keeps its original bytes', async () => {
  const res = await request(proxyPort, { path: '/plain.js', headers: { ...credentials, cookie: COOKIE } });
  const original = zlib.gzipSync(Buffer.from('const untouched = true;'));
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.deepEqual(res.body, original);
});

test('Host and Origin are rewritten to the listener and connection headers are dropped', async () => {
  const res = await request(proxyPort, {
    path: '/echo?x=1',
    headers: {
      ...credentials,
      cookie: COOKIE,
      host: '192.168.1.50:3080',
      origin: 'http://192.168.1.50:3080',
      'proxy-connection': 'keep-alive',
      'sec-fetch-site': 'same-origin',
      'x-custom': 'kept',
    },
  });
  const { headers: seen, body } = JSON.parse(res.body.toString());
  assert.equal(seen.host, `127.0.0.1:${dsh.port}`);
  assert.equal(seen.origin, `http://127.0.0.1:${dsh.port}`);
  assert.equal(seen['sec-fetch-site'], 'same-origin');
  assert.equal(seen['x-custom'], 'kept');
  assert.equal(seen.cookie, COOKIE);
  assert.equal(seen['proxy-connection'], undefined);
  assert.equal(seen['proxy-authorization'], undefined);
  assert.equal(body, '');
});

test('event streams are not buffered', async () => {
  const res = await request(proxyPort, { path: '/stream', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.body.toString(), 'data: 1\n\ndata: 2\n\n');
});

test('a response that falls silent for longer than a pooled socket may idle is not cut off', async () => {
  const res = await request(proxyPort, { path: '/slow', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), 'first\nsecond\n');
});

test('an idle WebSocket survives longer than a pooled socket may idle', async () => {
  const { socket } = await upgrade(proxyPort, '/api/remote.mux', { ...credentials, cookie: COOKIE });
  try {
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    const replied = new Promise((resolve) => socket.once('data', resolve));
    socket.write('still here');
    assert.equal((await replied).toString(), 'still here');
  } finally {
    socket.destroy();
  }
});

test('HEAD requests and unknown paths are relayed as they are', async () => {
  const head = await request(proxyPort, { method: 'HEAD', path: '/', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  const missing = await request(proxyPort, { path: '/nowhere', headers: { ...credentials, cookie: COOKIE } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.toString(), 'not found');
});

test('a WebSocket opens with the session cookie and carries data both ways', async () => {
  const { status, headers, socket } = await upgrade(proxyPort, '/api/remote.mux', { ...credentials, cookie: COOKIE, origin: 'http://192.168.1.50:3080' });
  const [tunnel] = dsh.tunnels;
  assert.ok(tunnel, 'the tunnel reached dsh');
  // The proxy's end of the browser's connection, found through the browser's port number.
  const relay = [...accepted].find((connection) => connection.remotePort === socket.localPort);
  assert.ok(relay, 'the proxy accepted the connection');
  try {
    assert.equal(status, 101);
    assert.equal(headers.upgrade, 'websocket');
    assert.equal(headers.connection, 'Upgrade');
    assert.ok(headers['sec-websocket-accept']);

    const replied = new Promise((resolve) => socket.once('data', resolve));
    socket.write('ping through the proxy');
    assert.equal((await replied).toString(), 'ping through the proxy');
  } finally {
    socket.destroy();
  }

  // The browser's FIN travelled to dsh, and the stand-in ignores it: only the proxy can end this.
  await waitFor(() => tunnel.readableEnded, 3000, "the browser's FIN reaches dsh");
  await waitFor(() => relay.destroyed, 3000, 'the proxy drops its end of the tunnel after a half-close');
});

test('a WebSocket without proxy credentials never reaches dsh', async () => {
  const seenBefore = dsh.seen.length;
  const refused = await upgrade(proxyPort, '/api/remote.mux', { cookie: COOKIE });
  assert.equal(refused.status, 401);
  assert.equal(refused.body, '');
  assert.equal(dsh.seen.length, seenBefore);
});

test("dsh's own refusal of an upgrade is relayed intact", async () => {
  const refused = await upgrade(proxyPort, '/api/remote.mux', credentials);
  assert.equal(refused.status, 401);
  assert.equal(refused.headers['content-type'], 'text/plain');
  assert.equal(refused.headers.connection, 'close');
  assert.equal(refused.body, 'unauthorized');
});

test("an upgrade refusal that is too large to be one is dropped instead of relayed", async () => {
  await assert.rejects(upgrade(proxyPort, '/api/remote.mux?huge', credentials), /aborted|ECONNRESET|socket hang up/);
  // The proxy is still in one piece afterwards.
  assert.equal((await request(proxyPort, { path: '/nowhere', headers: { ...credentials, cookie: COOKIE } })).status, 404);
});

test('a request body reaches dsh', async () => {
  const posted = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      agent: once,
      method: 'POST',
      path: '/echo',
      headers: { ...credentials, cookie: COOKIE, 'content-type': 'application/json', 'content-length': 17 },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    req.on('error', reject);
    req.end('{"hello":"world"}');
  });
  const echoed = JSON.parse(posted);
  assert.equal(echoed.body, '{"hello":"world"}');
  assert.equal(echoed.headers['content-length'], '17');
  assert.equal(echoed.headers['content-type'], 'application/json');
});

test('a silent dsh produces a 502 instead of a hung request or a crash', async () => {
  const spare = http.createServer();
  await new Promise((resolve) => spare.listen(0, '127.0.0.1', resolve));
  const closedPort = spare.address().port;
  await new Promise((resolve) => spare.close(resolve));

  const lonely = createProxyServer({ config: {}, upstream: createUpstream({ port: closedPort }), token: createLaunchToken() });
  const port = await listen(lonely.server);
  try {
    const res = await request(port, { path: '/api/session' });
    assert.equal(res.status, 502);
    const refused = await upgrade(port, '/api/remote.mux', {});
    assert.equal(refused.status, 502);
  } finally {
    close(lonely.server);
  }
});

test('a route hook answers before dsh, and its failures become a 500', async () => {
  const route = async (req, res) => {
    if (req.url === '/__health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return true;
    }
    if (req.url === '/broken') throw new Error('hook failed');
    return false;
  };
  const hooked = createProxyServer({ config: {}, upstream: createUpstream({ port: dsh.port }), token: createLaunchToken(), route });
  const port = await listen(hooked.server);
  try {
    assert.equal((await request(port, { path: '/__health' })).body.toString(), '{"ok":true}');
    const failed = await request(port, { path: '/broken' });
    assert.equal(failed.status, 500);
    assert.match(failed.body.toString(), /hook failed/);
    assert.equal((await request(port, { path: '/nowhere', headers: { cookie: COOKIE } })).status, 404, 'unhandled requests still go to dsh');
  } finally {
    close(hooked.server);
  }
});
