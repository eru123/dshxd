// Stand-ins for the two programs the image drives: the dsh command and npm. Both are plain
// scripts started with node, so the tests need nothing but Node itself.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

// Invoked as: dsh web --patch <overlay> --port <n> --no-open [extra args], or:
// dsh plugin --profile <name> add <spec>. The plugin command leaves in the profile what dsh's own
// installer leaves: a link dependency, and the plugin appended to the bundle list.
export const FAKE_DSH = `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const portOf = () => Number(process.argv[process.argv.indexOf('--port') + 1]);
if (process.argv[2] === 'plugin') {
  const profile = path.join(process.env.DSH_HOME, 'profiles', process.argv[process.argv.indexOf('--profile') + 1]);
  const spec = process.argv[process.argv.indexOf('add') + 1];
  if (process.env.FAKE_DSH_PLUGIN_LOG) fs.appendFileSync(process.env.FAKE_DSH_PLUGIN_LOG, spec + '\\n');
  if (process.env.FAKE_DSH_PLUGIN_REFUSES && spec.includes(process.env.FAKE_DSH_PLUGIN_REFUSES)) {
    console.error('dsh: plugin command failed; refused by the test');
    process.exit(1);
  }
  fs.mkdirSync(profile, { recursive: true });
  const file = path.join(profile, 'package.json');
  const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {
    name: 'dsh-profile-' + path.basename(profile),
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  };
  const plugin = JSON.parse(fs.readFileSync(path.join(spec.slice('link:'.length), 'package.json')));
  manifest.dependencies[plugin.name] = spec;
  manifest.dsh.profile.bundles.push(plugin.name);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\\n');
  console.log('+ ' + plugin.name + ' <- ' + spec);
  process.exit(0);
}
if (process.env.FAKE_DSH_EXIT) {
  console.error('fatal: cannot boot');
  process.exit(Number(process.env.FAKE_DSH_EXIT));
}
if (process.env.FAKE_DSH_HANG) {
  console.log('dsh web: starting');
  setInterval(() => {}, 1000);
} else {
  const port = portOf();
  http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      password: process.env.PROXY_PASSWORD ?? null,
      username: process.env.PROXY_USERNAME ?? null,
      token: process.env.DSH_TOKEN ?? null,
      telemetry: process.env.DSH_TELEMETRY_DISABLED ?? null,
      socket: process.env.DSHXD_SOCKET ?? null,
    }));
  }).listen(port, '127.0.0.1', () => {
    // dsh prints its launch line a moment after its port starts answering.
    const announce = () => console.log('dsh web: http://127.0.0.1:' + port + '/?token=fake-launch-token-1234567890');
    if (process.env.FAKE_DSH_DELAY) setTimeout(announce, Number(process.env.FAKE_DSH_DELAY));
    else announce();
  });
}
`;

// Answers "view" from fixed data and makes "install" lay down a package holding the dsh stand-in.
export const FAKE_NPM = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const registry = process.env.npm_config_registry;
const fail = (message) => { console.error('npm error ' + message); process.exit(1); };
if (args[0] === 'view') {
  if (process.env.FAKE_NPM_VIEW_FAILS) fail('network unreachable');
  if (args[2] === 'dist-tags') console.log(JSON.stringify({ latest: '2.0.0', next: '2.1.0-rc.1', _fromRegistry: registry }, null, 2));
  else if (args[2] === 'versions') console.log(JSON.stringify(['1.0.0', '2.0.0', '2.1.0-rc.1'], null, 2));
  else fail('unknown field ' + args[2]);
} else if (args[0] === 'install') {
  const option = (name) => args[args.indexOf(name) + 1];
  const spec = args.find((argument) => argument.startsWith('@deepseek-ai/dsh@'));
  console.log('fake npm: ' + args.join(' ') + ' (registry ' + registry + ')');
  if (process.env.FAKE_NPM_INSTALL_FAILS) fail('no version matches ' + spec);
  const finish = () => {
    const prefix = option('--prefix');
    const asked = spec.slice('@deepseek-ai/dsh@'.length);
    const root = path.join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: asked === 'latest' ? '2.0.0' : asked }));
    fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(prefix, 'bin', 'dsh'), fs.readFileSync(process.env.FAKE_DSH_SCRIPT));
    fs.chmodSync(path.join(prefix, 'bin', 'dsh'), 0o755);
    for (let step = 1; step <= 3; step += 1) console.log('step ' + step + '/3');
  };
  if (process.env.FAKE_NPM_INSTALL_DELAY_MS) setTimeout(finish, Number(process.env.FAKE_NPM_INSTALL_DELAY_MS));
  else finish();
} else {
  fail('unexpected command ' + args[0]);
}
`;

// Silent, unless DSHXD_TEST_LOG is set: then every test shows what the code under test says.
export const quiet = process.env.DSHXD_TEST_LOG
  ? {
      info: (message) => console.log(`    info  ${message}`),
      warn: (message) => console.log(`    warn  ${message}`),
      error: (message) => console.log(`    error ${message}`),
    }
  : { info() {}, warn() {}, error() {} };

/** A private directory holding the two stand-ins, plus their paths. Removed after the tests. */
export function writeStandIns() {
  const directory = mkdtempSync(path.join(tmpdir(), 'dshxd-test-'));
  const scripts = {};
  for (const [name, source] of [['dsh.js', FAKE_DSH], ['npm.js', FAKE_NPM]]) {
    scripts[name] = path.join(directory, name);
    writeFileSync(scripts[name], source);
    chmodSync(scripts[name], 0o755);
  }
  after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, dsh: scripts['dsh.js'], npm: scripts['npm.js'] };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

export function close(server) {
  server.close();
  server.closeAllConnections();
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `predicate` holds. Returns whether it did before the deadline. */
export async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(20);
  return predicate();
}
