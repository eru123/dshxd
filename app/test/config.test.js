import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, splitArgs } from '../lib/config.js';

test('defaults match a plain docker run of the image', () => {
  const config = loadConfig({});
  assert.equal(config.dshPort, 3079);
  assert.equal(config.proxyPort, 3080);
  assert.equal(config.startupTimeoutMs, 120_000);
  assert.equal(config.installDir, '/opt/dsh');
  assert.equal(config.workdir, '/workspace');
  assert.equal(config.home, path.join(homedir(), '.dsh'));
  assert.equal(config.pluginsDir, '/opt/dsh-plugins');
  assert.equal(config.registry, 'https://registry.npmjs.org/');
  assert.deepEqual(config.dshArgs, []);
  assert.equal(config.authEnabled, false);
});

test('the environment overrides every setting', () => {
  const config = loadConfig({
    DSH_PORT: '4000',
    PROXY_PORT: '8080',
    DSH_STARTUP_TIMEOUT: '60',
    PROXY_USERNAME: 'alice',
    PROXY_PASSWORD: 's3cret',
    DSH_INSTALL_DIR: '/srv/dsh',
    DSH_WORKDIR: '/projects',
    DSH_HOME: '/data/dsh',
    DSH_PLUGINS_DIR: '/data/plugins',
    NPM_CONFIG_REGISTRY: 'https://mirror.example/',
    DSH_ARGS: '--trusted-host dsh.lan --public-url "https://dsh.lan/"',
  });
  assert.equal(config.dshPort, 4000);
  assert.equal(config.proxyPort, 8080);
  assert.equal(config.startupTimeoutMs, 60_000);
  assert.equal(config.authEnabled, true);
  assert.equal(config.installDir, '/srv/dsh');
  assert.equal(config.workdir, '/projects');
  assert.equal(config.home, '/data/dsh');
  assert.equal(config.pluginsDir, '/data/plugins');
  assert.equal(config.registry, 'https://mirror.example/');
  assert.deepEqual(config.dshArgs, ['--trusted-host', 'dsh.lan', '--public-url', 'https://dsh.lan/']);
});

test('a blank DSH_HOME means the default, the way dsh reads it', () => {
  assert.equal(loadConfig({ DSH_HOME: '  ' }).home, path.join(homedir(), '.dsh'));
});

test('auth needs both a username and a password', () => {
  assert.equal(loadConfig({ PROXY_USERNAME: 'alice' }).authEnabled, false);
  assert.equal(loadConfig({ PROXY_PASSWORD: 's3cret' }).authEnabled, false);
  assert.equal(loadConfig({ PROXY_USERNAME: 'alice', PROXY_PASSWORD: 's3cret' }).authEnabled, true);
});

test('invalid ports and matching ports are refused', () => {
  assert.throws(() => loadConfig({ DSH_PORT: 'abc' }), /DSH_PORT must be a port number/);
  assert.throws(() => loadConfig({ PROXY_PORT: '0' }), /PROXY_PORT must be a port number/);
  assert.throws(() => loadConfig({ PROXY_PORT: '70000' }), /PROXY_PORT must be a port number/);
  assert.throws(() => loadConfig({ DSH_PORT: '3080', PROXY_PORT: '3080' }), /must differ/);
  assert.throws(() => loadConfig({ DSH_STARTUP_TIMEOUT: 'soon' }), /DSH_STARTUP_TIMEOUT/);
});

test('splitArgs honors quotes and drops empty arguments', () => {
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs(`--a "two words" 'three words'`), ['--a', 'two words', 'three words']);
  assert.deepEqual(splitArgs('  --host   10.0.0.7  '), ['--host', '10.0.0.7']);
});
