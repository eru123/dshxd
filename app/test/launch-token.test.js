import assert from 'node:assert/strict';
import test from 'node:test';
import { createLaunchToken } from '../lib/launch-token.js';

const LAUNCH_LINE = 'dsh web: http://127.0.0.1:3079/?token=Y6qxXSYaBrQ1ljaGAjCkv7qk0V6Wt0usKNcIkKqLVz4';

test('the token is read from the launch line dsh prints', () => {
  const token = createLaunchToken();
  assert.equal(token.get(), '');
  assert.equal(token.readFromLine('something else'), false);
  assert.equal(token.readFromLine(LAUNCH_LINE), true);
  assert.equal(token.get(), 'Y6qxXSYaBrQ1ljaGAjCkv7qk0V6Wt0usKNcIkKqLVz4');
});

test('a later launch line replaces the token, and reset forgets it', () => {
  const token = createLaunchToken();
  token.readFromLine('dsh web: http://127.0.0.1:3079/?token=first-token-000000');
  token.readFromLine('dsh web: http://127.0.0.1:3079/?token=second-token-000000');
  assert.equal(token.get(), 'second-token-000000');
  token.reset();
  assert.equal(token.get(), '');
});

test('a token given by hand wins and dsh output is ignored', () => {
  const token = createLaunchToken('given-by-hand-token');
  assert.equal(token.get(), 'given-by-hand-token');
  assert.equal(token.readFromLine(LAUNCH_LINE), false);
  assert.equal(token.get(), 'given-by-hand-token');
  token.reset();
  assert.equal(token.get(), 'given-by-hand-token');
});

test('short or malformed values are not mistaken for a token', () => {
  const token = createLaunchToken();
  assert.equal(token.readFromLine('token=short'), false);
  assert.equal(token.readFromLine('mytoken=abcdefghijklmnopqrst'), false);
  assert.equal(token.readFromLine('https://example.com/?tokens=abcdefghijklmnopqrst'), false);
  assert.equal(token.get(), '');
});
