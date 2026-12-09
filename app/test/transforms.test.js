import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  LOOPBACK_CHECK,
  RANDOM_UUID_POLYFILL,
  injectIntoHead,
  parseEncoding,
  rewriterFor,
  rewriteBody,
  unlockLoopbackCheck,
} from '../lib/transforms.js';

test('injectIntoHead places the snippet ahead of the page scripts', () => {
  const page = '<!doctype html>\n<html lang="en">\n  <head><base href="./"><script>1</script></head>';
  const injected = injectIntoHead(page, '<script>p</script>');
  assert.equal(injected, '<!doctype html>\n<html lang="en">\n  <head><script>p</script><base href="./"><script>1</script></head>');
});

test('injectIntoHead keeps a leading charset declaration first', () => {
  const page = '<html><head><meta charset="utf-8"><title>t</title></head></html>';
  assert.equal(injectIntoHead(page, '<script>p</script>'), '<html><head><meta charset="utf-8"><script>p</script><title>t</title></head></html>');

  const httpEquiv = '<html><head>\n  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">\n<script>1</script>';
  assert.ok(injectIntoHead(httpEquiv, 'X').startsWith('<html><head>\n  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">X'));
});

test('injectIntoHead handles a head with attributes, a missing head, and <header>', () => {
  assert.equal(injectIntoHead('<html><head lang="en">a</head>', 'X'), '<html><head lang="en">Xa</head>');
  assert.equal(injectIntoHead('<p>no head</p>', 'X'), 'X<p>no head</p>');
  // <header> is not the start of a head element.
  assert.equal(injectIntoHead('<body><header>h</header>', 'X'), 'X<body><header>h</header>');
});

test('unlockLoopbackCheck replaces the check only when the code contains it', () => {
  const source = `const c={isLoopback:transport?.ownsHost===true||${LOOPBACK_CHECK},x:1};`;
  assert.equal(unlockLoopbackCheck(source), 'const c={isLoopback:transport?.ownsHost===true||true,x:1};');
  assert.equal(unlockLoopbackCheck('const a = 1;'), null);
});

test('rewriterFor only buffers dsh HTML and JavaScript', () => {
  assert.equal(typeof rewriterFor('GET', 200, 'text/html; charset=utf-8'), 'function');
  assert.equal(typeof rewriterFor('GET', 200, 'text/javascript; charset=utf-8'), 'function');
  assert.equal(rewriterFor('GET', 200, 'application/json'), null);
  assert.equal(rewriterFor('GET', 200, 'text/event-stream'), null);
  assert.equal(rewriterFor('GET', 200, 'image/png'), null);
  assert.equal(rewriterFor('HEAD', 200, 'text/html'), null);
  assert.equal(rewriterFor('GET', 304, 'text/javascript'), null);
  assert.equal(rewriterFor('GET', 404, 'text/html'), null);
});

test('parseEncoding reads the first token and treats none as identity', () => {
  assert.equal(parseEncoding(undefined), 'identity');
  assert.equal(parseEncoding(''), 'identity');
  assert.equal(parseEncoding('gzip'), 'gzip');
  assert.equal(parseEncoding('BR'), 'br');
  assert.equal(parseEncoding('gzip, br'), 'gzip');
});

const HTML = '<html><head><title>dsh</title></head><body>hello</body></html>';
const JS = `before ${LOOPBACK_CHECK} after`;
const htmlRewrite = (text) => injectIntoHead(text, RANDOM_UUID_POLYFILL);

for (const [encoding, pack, unpack] of [
  ['identity', (body) => body, (body) => body],
  ['gzip', zlib.gzipSync, zlib.gunzipSync],
  ['deflate', zlib.deflateSync, zlib.inflateSync],
  ['br', zlib.brotliCompressSync, zlib.brotliDecompressSync],
]) {
  test(`rewriteBody rewrites a ${encoding} response and keeps it ${encoding}`, async () => {
    const result = await rewriteBody(pack(Buffer.from(HTML)), encoding, htmlRewrite);
    assert.equal(result.encoding, encoding);
    const sent = unpack(result.body).toString();
    assert.ok(sent.includes(RANDOM_UUID_POLYFILL), 'polyfill is injected');
    assert.ok(sent.includes('<title>dsh</title>'), 'page content is kept');
    assert.ok(sent.indexOf(RANDOM_UUID_POLYFILL) < sent.indexOf('<title>'), 'polyfill runs first');
  });
}

test('rewriteBody accepts bare deflate', async () => {
  const result = await rewriteBody(zlib.deflateRawSync(Buffer.from(JS)), 'deflate', unlockLoopbackCheck);
  assert.equal(zlib.inflateSync(result.body).toString(), 'before true after');
});

test('rewriteBody returns null when there is nothing to change', async () => {
  assert.equal(await rewriteBody(zlib.gzipSync(Buffer.from('const a = 1;')), 'gzip', unlockLoopbackCheck), null);
});

test('rewriteBody leaves an encoding it cannot decode alone', async () => {
  assert.equal(await rewriteBody(Buffer.from(HTML), 'compress', htmlRewrite), null);
});

test('the polyfill is a valid UUID v4 generator', () => {
  // Run the injected script against a stand-in for the browser's crypto object.
  const calls = [];
  const fakeCrypto = {
    getRandomValues(array) {
      for (let i = 0; i < array.length; i += 1) array[i] = (i * 17 + 3) & 255;
      calls.push(array.length);
      return array;
    },
  };
  const source = RANDOM_UUID_POLYFILL.replace(/^<script>|<\/script>$/g, '');
  new Function('crypto', source)(fakeCrypto);
  const uuid = fakeCrypto.randomUUID();
  assert.deepEqual(calls, [16]);
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // Version and variant bits are forced, the rest comes from the random bytes.
  assert.equal(uuid, '03142536-4758-497a-8b9c-adbecfe0f102');

  // An implementation that already exists is left alone.
  const existing = { randomUUID: () => 'already-there', getRandomValues: () => { throw new Error('must not be called'); } };
  new Function('crypto', source)(existing);
  assert.equal(existing.randomUUID(), 'already-there');
});
