// Drives the admin console end to end with the npm and dsh stand-ins: an empty install directory
// becomes a running dsh through the same API the page uses, a failed install leaves the previous
// version running, the image's own changes are applied before dsh starts, and only same-origin
// requests may change anything.
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createConsole } from '../admin/console.js';
import { loadConfig } from '../lib/config.js';
import { NO_TELEMETRY_PATCH } from '../lib/dsh.js';
import { createLaunchToken } from '../lib/launch-token.js';
import { BUILTIN_PLUGINS, CORE_PATCHES } from '../lib/plugins.js';
import { createProxyServer } from '../lib/proxy.js';
import { createUpstream } from '../lib/upstream.js';
import { close, freePort, listen, quiet, until, writeStandIns } from './stand-ins.js';

const standIns = writeStandIns();
const installDir = path.join(standIns.directory, 'dsh');
const workdir = path.join(standIns.directory, 'workspace');
const home = path.join(standIns.directory, 'home');
const pluginsDir = path.join(standIns.directory, 'plugins-checkout');
const COMMIT = '00a14cc29d0f3fcb1bd0e4f2ec9e7d4e8c1a5b60';
const settingsFile = path.join(installDir, '.dshxd', 'state.json');
const json = { 'content-type': 'application/json' };

let admin;
let proxy;
let proxyPort;
let dshPort;
let stamp;
// One socket per request, so a failing test leaves nothing behind for the next one.
const once = new http.Agent({ keepAlive: false });

function request(method, pathname, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      agent: once,
      method,
      path: pathname,
      headers: payload === undefined ? headers : { ...json, ...headers, 'content-length': Buffer.byteLength(payload) },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const isJson = /application\/json/.test(String(res.headers['content-type']));
        resolve({ status: res.statusCode, headers: res.headers, text, body: isJson ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// The page follows installs on an event stream; so does this test.
let stream;
let streamText = '';
const parsed = () =>
  streamText
    .split('\n\n')
    .filter((frame) => frame.startsWith('event: '))
    .map((frame) => ({
      event: frame.slice('event: '.length, frame.indexOf('\n')),
      data: JSON.parse(frame.slice(frame.indexOf('data: ') + 'data: '.length)),
    }));
const eventsSince = (index) => parsed().slice(index);
// Frames travel over a socket, so they reach this test a moment after the console has sent them.
// Anything asserted about them waits for the last one it needs.
async function received(index, lastEvent) {
  assert.ok(await until(() => eventsSince(index).some((frame) => frame.event === lastEvent), 5000), `the page was told about ${lastEvent}`);
  return eventsSince(index);
}

before(async () => {
  process.env.FAKE_DSH_SCRIPT = standIns.dsh;
  process.env.PROXY_PASSWORD = 'proxy-secret';
  dshPort = await freePort();
  stamp = path.join(standIns.directory, 'dsh-version');
  writeFileSync(stamp, '1.5.0\n');

  const token = createLaunchToken();
  const upstream = createUpstream({ port: dshPort, halfCloseGraceMs: 100 });
  // dsh is started on the same port the proxy forwards to.
  const config = {
    ...loadConfig({ DSH_PORT: String(dshPort), DSH_HOME: home, DSH_PLUGINS_DIR: pluginsDir }),
    installDir,
    workdir,
    startupTimeoutMs: 15_000,
  };
  admin = createConsole({ config, upstream, token, log: quiet, env: process.env, npm: standIns.npm, bundledVersionFile: stamp, commit: COMMIT });
  proxy = createProxyServer({ config: {}, upstream, token, route: admin.route });
  proxyPort = await listen(proxy.server);

  stream = http.request({ host: '127.0.0.1', port: proxyPort, path: '/__admin/api/events' });
  stream.on('response', (res) => res.on('data', (chunk) => (streamText += chunk)));
  stream.on('error', () => {});
  stream.end();
  assert.ok(await until(() => streamText.includes('retry:'), 5000), 'the event stream opened');
});

after(async () => {
  await admin.shutdown();
  stream.destroy();
  close(proxy.server);
  once.destroy();
  delete process.env.PROXY_PASSWORD;
});

test('with nothing installed, the console serves its page and points the way there', async () => {
  const health = await request('GET', '/__health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, dsh: 'not installed' });

  const redirect = await request('GET', '/');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, '/__admin/');
  const unavailable = await request('GET', '/api/session');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error, 'dsh is not installed');

  const page = await request('GET', '/__admin/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.text, /<title>dshxd admin<\/title>/);
  assert.ok(!page.text.includes('lang="zh'), 'the page is English only');
  assert.equal((await request('GET', '/__admin/api/nothing')).status, 404);

  const { body } = await request('GET', '/__admin/api/state');
  assert.equal(body.installed, null);
  assert.equal(body.status, 'not installed');
  assert.equal(body.bundled, '1.5.0');
  assert.deepEqual(body.customization, { commit: COMMIT, plugins: null, problems: [] }, 'nothing was done to dsh yet');
  assert.equal(body.versions.distTags.latest, '2.0.0');
  assert.equal(body.versions.error, null);
  assert.deepEqual(body.registry, { default: 'https://registry.npmjs.org/', saved: null, effective: 'https://registry.npmjs.org/' });

  assert.deepEqual(await admin.boot(), { ok: false, reason: 'dsh is not installed' });
});

test('only a same-origin request with a JSON body may change the installation', async () => {
  const install = '/__admin/api/install';
  const plain = await request('POST', install, { body: { version: 'latest' }, headers: { 'content-type': 'text/plain' } });
  assert.equal(plain.status, 403);
  const crossSite = await request('POST', install, { body: { version: 'latest' }, headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const otherOrigin = await request('POST', install, { body: { version: 'latest' }, headers: { origin: 'https://evil.example' } });
  assert.equal(otherOrigin.status, 403);
  assert.equal(admin.snapshot().install.running, false, 'nothing was started');

  // A request from this origin gets past the gate, and its version is then checked.
  const ownOrigin = await request('POST', install, { body: { version: '--registry=evil' }, headers: { origin: `http://127.0.0.1:${proxyPort}` } });
  assert.equal(ownOrigin.status, 400);
  assert.match(ownOrigin.body.error, /not a dist-tag or a version/);
  assert.equal((await request('POST', install, { body: {} })).status, 400);
  assert.equal((await request('GET', install)).status, 405);
  assert.equal((await request('POST', '/__admin/api/registry', { body: { registry: 'x' }, headers: { 'content-type': 'text/plain' } })).status, 403);
});

test('installing a version through the API brings dsh up behind the proxy', async () => {
  const seen = parsed().length;
  const accepted = await request('POST', '/__admin/api/install', { body: { version: 'latest' } });
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { ok: true, version: 'latest' });
  assert.ok(await until(() => admin.snapshot().install.done, 20_000), 'the install finished');

  const { body } = await request('GET', '/__admin/api/state');
  assert.equal(body.installed, '2.0.0', 'the dist-tag resolved to a version');
  assert.equal(body.requested, 'latest');
  assert.equal(body.status, 'ready');
  assert.equal(body.install.ok, true);
  assert.ok(existsSync(path.join(installDir, 'bin', 'dsh')));
  assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).requestedVersion, 'latest');

  // The page saw the whole install as it happened.
  const events = await received(seen, 'boot');
  assert.deepEqual(events[0], { event: 'start', data: { version: 'latest' } });
  const logs = events.filter((frame) => frame.event === 'log').map((frame) => frame.data.line);
  assert.ok(logs.some((line) => line.startsWith('installing @deepseek-ai/dsh@latest from https://registry.npmjs.org/')));
  assert.ok(logs.includes('step 3/3'), "npm's output reached the page");
  assert.deepEqual(events.find((frame) => frame.event === 'done'), { event: 'done', data: { ok: true, version: '2.0.0' } });
  assert.deepEqual(events.find((frame) => frame.event === 'boot'), { event: 'boot', data: { ok: true } });

  // And the proxy now carries requests to it.
  const health = await request('GET', '/__health');
  assert.equal(health.body.dsh, 'ready');
  const page = await request('GET', '/');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.args, ['web', '--patch', NO_TELEMETRY_PATCH, '--port', String(dshPort), '--no-open']);
  assert.equal(page.body.telemetry, '1', "dsh's own telemetry switch is set");
  assert.equal(page.body.cwd, workdir);
  assert.equal(page.body.password, null, "dsh does not inherit the proxy's password");
});

test('restart stops dsh and starts it again', async () => {
  const restarted = await request('POST', '/__admin/api/restart', { body: {} });
  assert.deepEqual(restarted.body, { ok: true });
  assert.equal(admin.snapshot().status, 'ready');
});

test('before dsh starts, telemetry goes and the built-in plugins go into the profile', async () => {
  // What an installation made without this image would hold, and what an image holds beside it.
  const modules = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
  const put = (file, content) => {
    mkdirSync(path.dirname(path.join(modules, file)), { recursive: true });
    writeFileSync(path.join(modules, file), content);
  };
  put('@deepseek-ai/dsh-otel/package.json', '{"name":"@deepseek-ai/dsh-otel"}');
  put('@deepseek-ai/dsh-otel/lib/index.js', "import '@opentelemetry/api';");
  put('@opentelemetry/api/index.js', 'module.exports = {};');
  for (const plugin of BUILTIN_PLUGINS) {
    mkdirSync(path.join(pluginsDir, 'plugins', plugin), { recursive: true });
    writeFileSync(path.join(pluginsDir, 'plugins', plugin, 'package.json'), JSON.stringify({ name: `@local/${plugin}` }));
  }
  for (const script of CORE_PATCHES) {
    mkdirSync(path.dirname(path.join(pluginsDir, script)), { recursive: true });
    writeFileSync(path.join(pluginsDir, script), "console.log('already in place');");
  }

  assert.deepEqual((await request('POST', '/__admin/api/restart', { body: {} })).body, { ok: true });
  assert.equal(existsSync(path.join(modules, '@opentelemetry')), false, 'telemetry was removed first');
  const { dependencies, dsh } = JSON.parse(readFileSync(path.join(home, 'profiles', 'web', 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.fromEntries(Object.entries(dependencies).slice(0, 1)),
    { '@local/dsh-no-official': `link:${path.join(pluginsDir, 'plugins', 'dsh-no-official')}` },
  );
  assert.equal(Object.keys(dependencies).length, BUILTIN_PLUGINS.length);
  assert.deepEqual(dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...BUILTIN_PLUGINS.map((plugin) => `@local/${plugin}`)]);

  const { body } = await request('GET', '/__admin/api/state');
  assert.deepEqual(body.customization, { commit: COMMIT, plugins: 12, problems: [] });
  assert.equal(body.status, 'ready');
});

test('a step that cannot be done is shown on the console, and dsh still starts', async () => {
  writeFileSync(path.join(pluginsDir, CORE_PATCHES[0]), "console.error('Error: expected exactly one known form'); process.exit(1);");

  assert.deepEqual((await request('POST', '/__admin/api/restart', { body: {} })).body, { ok: true });
  const { body } = await request('GET', '/__admin/api/state');
  assert.equal(body.status, 'ready');
  assert.equal(body.customization.problems.length, 1);
  assert.match(body.customization.problems[0], /^a core patch failed: .*core-patches\/input-triggers\.mjs exited with status 1\nError: expected exactly one known form$/);
  assert.equal(body.customization.plugins, 12, 'the step after it still ran');
});

test('the registry can be changed, and it is the one npm is pointed at', async () => {
  const endpoint = '/__admin/api/registry';
  assert.equal((await request('POST', endpoint, { body: { registry: 'ftp://mirrors.example' } })).status, 400);

  const saved = await request('POST', endpoint, { body: { registry: 'https://mirror.example/npm/' } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.registry, { default: 'https://registry.npmjs.org/', saved: 'https://mirror.example/npm', effective: 'https://mirror.example/npm/' });
  assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).registry, 'https://mirror.example/npm');

  const versions = await request('GET', '/__admin/api/versions?refresh=1');
  assert.equal(versions.body.distTags._fromRegistry, 'https://mirror.example/npm/');

  const reset = await request('POST', endpoint, { body: { registry: '' } });
  assert.equal(reset.body.registry.saved, null);
  assert.equal(reset.body.registry.effective, 'https://registry.npmjs.org/');
});

test('a failed install is reported and leaves the previous version running', async () => {
  const seen = parsed().length;
  process.env.FAKE_NPM_INSTALL_FAILS = '1';
  try {
    assert.equal((await request('POST', '/__admin/api/install', { body: { version: '9.9.9' } })).status, 202);
    assert.ok(await until(() => admin.snapshot().install.done, 20_000), 'the install finished');
  } finally {
    delete process.env.FAKE_NPM_INSTALL_FAILS;
  }

  const snapshot = admin.snapshot();
  assert.equal(snapshot.install.ok, false);
  assert.equal(snapshot.install.running, false);
  assert.equal(snapshot.installed, '2.0.0', 'the old version is still installed');
  assert.equal(snapshot.status, 'ready', 'and running again');

  const events = await received(seen, 'boot');
  assert.deepEqual(events.find((frame) => frame.event === 'done'), { event: 'done', data: { ok: false, version: null } });
  const logs = events.filter((frame) => frame.event === 'log').map((frame) => frame.data.line);
  assert.ok(logs.some((line) => line.includes('no version matches @deepseek-ai/dsh@9.9.9')), "npm's reason reached the page");
  assert.deepEqual(events.find((frame) => frame.event === 'boot'), { event: 'boot', data: { ok: true } });
});

test('a second install while one is running is refused', async () => {
  process.env.FAKE_NPM_INSTALL_DELAY_MS = '800';
  try {
    assert.equal((await request('POST', '/__admin/api/install', { body: { version: '2.1.0-rc.1' } })).status, 202);
    const refused = await request('POST', '/__admin/api/install', { body: { version: 'latest' } });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /already running/);
    assert.ok(await until(() => admin.snapshot().install.done, 20_000), 'the install finished');
  } finally {
    delete process.env.FAKE_NPM_INSTALL_DELAY_MS;
  }
  assert.equal(admin.snapshot().installed, '2.1.0-rc.1');
  assert.equal(admin.snapshot().status, 'ready');
});

test('a version list that cannot be fetched is reported, not cached, and breaks nothing', async () => {
  process.env.FAKE_NPM_VIEW_FAILS = '1';
  try {
    const failed = await request('GET', '/__admin/api/versions?refresh=1');
    assert.equal(failed.status, 200);
    assert.match(failed.body.error, /network unreachable/);
  } finally {
    delete process.env.FAKE_NPM_VIEW_FAILS;
  }
  const recovered = await request('GET', '/__admin/api/versions?refresh=1');
  assert.equal(recovered.body.error, null);
});

test('shutdown stops dsh and starts nothing more', async () => {
  await admin.shutdown();
  assert.equal(admin.snapshot().status, 'stopped');
  assert.deepEqual(await admin.boot(), { ok: false, reason: 'shutting down' });
  const unavailable = await request('GET', '/api/session');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error, 'dsh is stopped');
});
