import http from 'node:http';
import { rewriteBody, rewriterFor } from './transforms.js';
import { pathnameOf } from './http.js';

// Headers that describe one connection rather than the message being carried across it.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// Requests for the page itself. dsh answers them with 401 until the browser holds a session
// cookie, which is the moment to perform the launch-token handshake for it.
const DOCUMENT_PATHS = new Set(['/', '/index.html']);

const MAX_REFUSAL_BYTES = 64 * 1024;

// How long one end of a WebSocket tunnel gets to finish after the other end has stopped reading.
const HALF_CLOSE_GRACE_MS = 10_000;

export function isDocumentRequest(req) {
  return req.method === 'GET' && DOCUMENT_PATHS.has(pathnameOf(req.url || '/'));
}

function withoutHopByHop(headers) {
  const named = new Set(String(headers.connection || '').toLowerCase().split(',').map((token) => token.trim()));
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

function headerBlock(headers) {
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
}

/** An upgrade response comes as raw [name, value, name, value] pairs, which are relayed verbatim. */
function rawHeaderBlock(rawHeaders) {
  let block = '';
  for (let i = 0; i < rawHeaders.length; i += 2) block += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`;
  return block;
}

function send(port, method, path, headers, agent) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent });
    req.on('response', resolve);
    req.on('error', reject);
    req.end();
  });
}

/**
 * Carries HTTP requests and WebSocket upgrades from the LAN-facing server to dsh's loopback
 * listener, changing as little as possible on the way through.
 */
export function createUpstream({ port, log = null, halfCloseGraceMs = HALF_CLOSE_GRACE_MS }) {
  const origin = `http://127.0.0.1:${port}`;
  // A pool of its own, set up like Node's global one, so that it can be emptied when dsh
  // restarts: a socket pooled from the previous process answers nothing.
  const agent = new http.Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 });

  // dsh accepts a request only when its Host is a loopback address and its Origin names that
  // same authority, so both are rewritten to the listener's own.
  function requestHeaders(headers) {
    const out = withoutHopByHop(headers);
    out.host = `127.0.0.1:${port}`;
    if (out.origin !== undefined) out.origin = origin;
    return out;
  }

  function fail(res, error, url = '') {
    if (log) log.warn(`cannot reach dsh for ${url}: ${error.code || error.message}`);
    if (res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('502 Bad Gateway: dsh is not answering');
  }

  // Performs dsh's launch-token handshake for the browser and relays the answer, which sets the
  // session cookie. The token itself stays inside the container.
  async function authorize(req, res, token) {
    const headers = requestHeaders(req.headers);
    // The handshake mints a new session, and dsh turns away a request that still carries an
    // expired cookie before it looks at the token.
    delete headers.cookie;
    headers['accept-encoding'] = 'identity';

    const incoming = await send(port, 'GET', `/?token=${encodeURIComponent(token)}`, headers, agent);
    if (incoming.statusCode !== 303) {
      log?.warn(`launch-token handshake was answered with ${incoming.statusCode}; the token may be stale`);
    }
    res.writeHead(incoming.statusCode, withoutHopByHop(incoming.headers));
    incoming.pipe(res);
  }

  async function respond(req, res, incoming, token) {
    if (incoming.statusCode === 401 && isDocumentRequest(req) && token?.get()) {
      incoming.resume();
      return authorize(req, res, token.get());
    }

    const rewriter = rewriterFor(req.method, incoming.statusCode, incoming.headers['content-type']);
    if (!rewriter) {
      res.writeHead(incoming.statusCode, withoutHopByHop(incoming.headers));
      incoming.pipe(res);
      return;
    }

    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const headers = withoutHopByHop(incoming.headers);
    let body = raw;

    try {
      const rewritten = await rewriteBody(raw, incoming.headers['content-encoding'], rewriter);
      if (rewritten) {
        body = rewritten.body;
        delete headers['content-encoding'];
        if (rewritten.encoding !== 'identity') headers['content-encoding'] = rewritten.encoding;
      }
    } catch (error) {
      // A body that cannot be decoded reaches the browser exactly as dsh sent it, unrewritten.
      log?.warn(`passing ${req.url} through unrewritten: ${error.message}`);
    }

    headers['content-length'] = body.length;
    res.writeHead(incoming.statusCode, headers);
    res.end(body);
  }

  function forwardRequest(req, res, { token } = {}) {
    const upstreamReq = http.request({
      host: '127.0.0.1',
      port,
      method: req.method,
      path: req.url,
      headers: requestHeaders(req.headers),
      agent,
    });
    upstreamReq.on('response', (incoming) => {
      respond(req, res, incoming, token).catch((error) => fail(res, error, req.url));
    });
    upstreamReq.on('error', (error) => fail(res, error, req.url));
    req.on('aborted', () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  }

  // Answers the browser with dsh's refusal of an upgrade: 401 without a session, 403 from
  // outside its Host fence. The explanation is a short sentence, so it is buffered and sent with
  // headers that describe it exactly; an answer of any other size is not a refusal.
  async function relayRefusal(socket, incoming) {
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > MAX_REFUSAL_BYTES) throw new Error(`refusal of ${incoming.statusCode} is too large to relay`);
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const headers = withoutHopByHop(incoming.headers);
    delete headers['content-length'];
    const statusLine = `HTTP/${incoming.httpVersion} ${incoming.statusCode} ${incoming.statusMessage}\r\n`;
    const headerBlockText = `${headerBlock(headers)}connection: close\r\ncontent-length: ${body.length}\r\n\r\n`;
    // One write for the whole answer: ending the socket twice would drop the body.
    socket.end(Buffer.concat([Buffer.from(statusLine + headerBlockText, 'latin1'), body]));
  }

  function forwardUpgrade(req, socket, head) {
    const headers = requestHeaders(req.headers);
    headers.connection = 'upgrade';
    headers.upgrade = String(req.headers.upgrade || 'websocket');
    const upstreamReq = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent });

    // Once the server hands the socket over it has no error handler of its own; an unwatched
    // error here would stop the whole process.
    socket.on('error', () => upstreamReq.destroy());

    upstreamReq.on('upgrade', (incoming, upstreamSocket, upstreamHead) => {
      socket.write(`HTTP/${incoming.httpVersion} ${incoming.statusCode} ${incoming.statusMessage}\r\n${rawHeaderBlock(incoming.rawHeaders)}\r\n`);
      // Whatever either side sent before the handshake finished is tunnel data, and is passed on.
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);

      const finish = () => {
        socket.destroy();
        upstreamSocket.destroy();
      };
      socket.on('close', finish);
      socket.on('error', finish);
      upstreamSocket.on('close', finish);
      upstreamSocket.on('error', finish);

      // HTTP server sockets allow half-open connections, so a FIN from one end only travels as
      // far as the other. When the other end does not answer it, the tunnel would stay half open
      // for good; it gets a moment to finish before the connection is dropped.
      for (const [ended, other] of [[socket, upstreamSocket], [upstreamSocket, socket]]) {
        ended.on('end', () => {
          if (other.readableEnded) return finish();
          const grace = setTimeout(finish, halfCloseGraceMs);
          other.once('end', () => clearTimeout(grace));
          other.once('close', () => clearTimeout(grace));
        });
      }

      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });

    upstreamReq.on('response', (incoming) => {
      relayRefusal(socket, incoming).catch((error) => {
        log?.warn(`dropping the refusal of ${req.url}: ${error.message}`);
        socket.destroy();
      });
    });

    upstreamReq.on('error', (error) => {
      if (log) log.warn(`cannot reach dsh for ${req.url}: ${error.code || error.message}`);
      if (socket.writable) {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } else {
        socket.destroy();
      }
    });

    upstreamReq.end();
  }

  /** Drops every connection to dsh. Call it once dsh has stopped. */
  function reset() {
    agent.destroy();
  }

  return { origin, forwardRequest, forwardUpgrade, reset };
}
