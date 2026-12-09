/**
 * Small HTTP helpers shared by the proxy and the admin console.
 */

/** The pathname of a request URL, without the query string. */
export function pathnameOf(url) {
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** Reads a JSON request body, refusing anything larger than `limit` bytes. */
export function readJson(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      // Destroying the socket is the only way to stop a client that keeps sending.
      if (size > limit) {
        reject(new Error('request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not an object');
        }
        resolve(parsed);
      } catch {
        reject(new Error('request body is not a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

/** The answer to `GET /__health`: 200 when the service can do its job, 503 otherwise. */
export function serveHealth(res, details, ok) {
  sendJson(res, ok ? 200 : 503, { ok, ...details });
}

export function rejectUnauthorized(res, challenge) {
  res.writeHead(401, {
    'WWW-Authenticate': challenge,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end('401 Unauthorized');
}

/** An upgrade request has no response object to answer through, so the status line is written to the raw socket. */
export function rejectUpgrade(socket, challenge) {
  socket.end(`HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ${challenge}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
