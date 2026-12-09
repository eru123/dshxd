import assert from 'node:assert/strict';
import test from 'node:test';
import { createBasicAuth } from '../lib/auth.js';

const request = (url, headers = {}) => ({ url, headers });
const basic = (credentials) => `Basic ${Buffer.from(credentials).toString('base64')}`;

const auth = createBasicAuth({ username: 'alice', password: 's3cret' });

test('auth is off until both a username and a password are set', () => {
  for (const credentials of [{}, { username: 'alice' }, { password: 's3cret' }]) {
    const { allows, enabled } = createBasicAuth(credentials);
    assert.equal(enabled, false);
    assert.equal(allows(request('/')), true);
    assert.equal(allows(request('/api/session')), true);
  }
  assert.equal(auth.enabled, true);
});

test('the right credentials pass and everything else is refused', () => {
  assert.equal(auth.allows(request('/', { authorization: basic('alice:s3cret') })), true);
  assert.equal(auth.allows(request('/', { authorization: basic('bob:s3cret') })), false);
  assert.equal(auth.allows(request('/', { authorization: basic('alice:wrong') })), false);
  assert.equal(auth.allows(request('/', { authorization: basic('alice:s3cret:') })), false);
  assert.equal(auth.allows(request('/')), false);
  assert.equal(auth.allows(request('/', { authorization: 'Bearer abc' })), false);
  assert.equal(auth.allows(request('/', { authorization: 'Basic !!!not-base64' })), false);
  assert.equal(auth.allows(request('/', { authorization: 'Basic ' })), false);
});

test('credentials are matched as UTF-8, the encoding the challenge asks browsers for', () => {
  const unicode = createBasicAuth({ username: 'üser', password: 'pässwörd' });
  assert.match(unicode.challenge, /charset="UTF-8"/);
  assert.equal(unicode.allows(request('/', { authorization: basic('üser:pässwörd') })), true);
  assert.equal(unicode.allows(request('/', { authorization: basic('üser:password') })), false);
});

test('icons, the manifest and the health probe are served without credentials', () => {
  for (const path of ['/manifest.webmanifest', '/favicon.svg', '/favicon-dark.svg', '/favicon.ico', '/apple-touch-icon.png', '/__health']) {
    assert.equal(auth.allows(request(path)), true, path);
    assert.equal(auth.allows(request(`${path}?v=1`)), true, path);
  }
  assert.equal(auth.allows(request('/favicon.svg/../../api/session')), false);
  assert.equal(auth.allows(request('/__healthcheck')), false);
});
