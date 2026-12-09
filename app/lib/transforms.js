import { promisify } from 'node:util';
import zlib from 'node:zlib';

/**
 * Browsers expose `crypto.randomUUID()` only in secure contexts, and a page opened over a LAN
 * address is not one. dsh releases before 0.2 call it to build RPC ids, which left their
 * realtime channel waiting forever. Later releases carry their own implementation and never
 * reach the fallback installed here.
 */
export const RANDOM_UUID_POLYFILL = '<script>(function(){if(typeof crypto!=="undefined"&&typeof crypto.randomUUID!=="function"){crypto.randomUUID=function(){var b=crypto.getRandomValues(new Uint8Array(16)),h="",i;b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;for(i=0;i<16;i++)h+=("0"+b[i].toString(16)).slice(-2);return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20)}}})();</script>';

// dsh shows its settings features only when the page was opened on a loopback hostname. Every
// request reaches this proxy from a LAN address, so the check is replaced with its answer.
export const LOOPBACK_CHECK = 'isLoopbackHostname(pageLocation.hostname)';

/**
 * Inserts a snippet at the top of the document's <head>, ahead of every script the page loads.
 * It goes after a leading charset declaration, which browsers only honor in the first 1024 bytes.
 */
export function injectIntoHead(html, snippet) {
  const head = /<head[\s>]/i.exec(html);
  const headEnd = head ? html.indexOf('>', head.index) : -1;
  if (headEnd === -1) return snippet + html;

  const rest = html.slice(headEnd + 1);
  const charset = /^\s*<meta[^>]*\scharset\s*=/i.exec(rest);
  const metaEnd = charset ? rest.indexOf('>', charset[0].length) : -1;
  const at = metaEnd === -1 ? headEnd + 1 : headEnd + 1 + metaEnd + 1;
  return html.slice(0, at) + snippet + html.slice(at);
}

/**
 * Makes dsh's settings features available over the LAN. Returns the changed source, or null
 * when the code does not contain the check.
 */
export function unlockLoopbackCheck(source) {
  return source.includes(LOOPBACK_CHECK) ? source.split(LOOPBACK_CHECK).join('true') : null;
}

/**
 * Picks the rewrite for a response, or null for responses that stream through untouched. Only
 * dsh's own HTML and JavaScript are rewritten; both have to be buffered whole to do it, which
 * must not happen to API replies, event streams, or downloads.
 */
export function rewriterFor(method, status, contentType) {
  if (method === 'HEAD' || status !== 200) return null;
  const type = String(contentType || '').toLowerCase();
  if (type.includes('text/html')) return (html) => injectIntoHead(html, RANDOM_UUID_POLYFILL);
  if (type.includes('javascript') || type.includes('ecmascript')) return unlockLoopbackCheck;
  return null;
}

export function parseEncoding(header) {
  const [first] = String(header || '').toLowerCase().split(',');
  return first.trim() || 'identity';
}

const z = {
  gunzip: promisify(zlib.gunzip),
  inflate: promisify(zlib.inflate),
  inflateRaw: promisify(zlib.inflateRaw),
  brotliDecompress: promisify(zlib.brotliDecompress),
  gzip: promisify(zlib.gzip),
  deflate: promisify(zlib.deflate),
  brotliCompress: promisify(zlib.brotliCompress),
};

const DECODE = {
  gzip: (body) => z.gunzip(body),
  // Some servers send bare deflate (RFC 1951) instead of the zlib wrapper, so both are tried.
  deflate: async (body) => {
    try {
      return await z.inflate(body);
    } catch {
      return z.inflateRaw(body);
    }
  },
  br: (body) => z.brotliDecompress(body),
};

const ENCODE = {
  // Level 1 is what dsh itself uses: most of the size for a fraction of the work.
  gzip: (body) => z.gzip(body, { level: 1 }),
  deflate: (body) => z.deflate(body),
  br: (body) => z.brotliCompress(body),
};

// Node ships zstd support since 22.15.
if (typeof zlib.zstdDecompress === 'function') {
  const zstdDecompress = promisify(zlib.zstdDecompress);
  const zstdCompress = promisify(zlib.zstdCompress);
  DECODE.zstd = (body) => zstdDecompress(body);
  ENCODE.zstd = (body) => zstdCompress(body);
}

/**
 * Decodes a response body, lets `rewrite` change the text, and encodes the result again in the
 * same format. dsh gzips its pages and scripts, and the text of a compressed body cannot be
 * searched or changed.
 *
 * Returns null when nothing changed and the original bytes should be sent as they are. Returns
 * `{ body, encoding }` otherwise; `encoding` is "identity" when encoding failed, so the caller
 * knows to drop the Content-Encoding header and send plain text.
 */
export async function rewriteBody(raw, contentEncoding, rewrite) {
  const encoding = parseEncoding(contentEncoding);
  // An encoding this Node cannot decode goes to the browser untouched rather than corrupted.
  const decode = DECODE[encoding];
  const encode = ENCODE[encoding];
  if (encoding !== 'identity' && (!decode || !encode)) return null;

  // Decoding failure means the body is not what its header says, so it is passed through as is.
  const text = (await (decode ? decode(raw) : raw)).toString('utf8');
  const rewritten = rewrite(text);
  if (rewritten === null || rewritten === text) return null;

  const body = Buffer.from(rewritten, 'utf8');
  try {
    return { body: encode ? await encode(body) : body, encoding };
  } catch {
    return { body, encoding: 'identity' };
  }
}
