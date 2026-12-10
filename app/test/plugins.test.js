// A small stand-in for the plugins checkout: two plugins, and one stub where each of the six
// core patch scripts lives. Checks how the built-in plugins get into a profile, what is left
// alone, and how a patch that no longer applies is reported.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, test } from 'node:test';
import { BUILTIN_PLUGINS, CORE_PATCHES, installBuiltinPlugins, pluginsCommit, applyCorePatches } from '../lib/plugins.js';
import { quiet, writeStandIns } from './stand-ins.js';

const standIns = writeStandIns();
let sandbox;
let pluginsDir;
let installDir;
let home;
// Every line the code under test says, in order.
const lines = [];
const log = {
  info: (message) => lines.push(`info ${message}`),
  warn: (message) => lines.push(`warn ${message}`),
  error: (message) => lines.push(`error ${message}`),
};
const calls = () => installBuiltinPlugins({ home, installDir, pluginsDir, dsh: standIns.dsh, env: process.env, log, plugins: ['dsh-brand', 'dsh-paths'] });

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A checkout with the plugins named in `names` and the six core patch scripts. */
function checkout(names) {
  for (const name of names) {
    write(path.join(pluginsDir, 'plugins', name, 'package.json'), JSON.stringify({ name: `@local/${name}`, version: '1.0.0' }));
  }
  for (const script of CORE_PATCHES) {
    write(
      path.join(pluginsDir, script),
      [
        "const file = process.argv[1];",
        "console.log('looking at ' + file);",
        "console.log(process.env.FAKE_PATCH_FAILS === file ? 'no known form found' : 'already in place');",
        "if (process.env.FAKE_PATCH_FAILS === file) { console.error('Error: expected exactly one known form'); process.exit(1); }",
      ].join('\n'),
    );
  }
}

const profile = () => JSON.parse(readFileSync(path.join(home, 'profiles', 'web', 'package.json'), 'utf8'));

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshxd-test-'));
  pluginsDir = path.join(sandbox, 'plugins-checkout');
  installDir = path.join(sandbox, 'dsh');
  home = path.join(sandbox, 'home');
  mkdirSync(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'), { recursive: true });
  lines.length = 0;
  delete process.env.FAKE_DSH_PLUGIN_REFUSES;
  delete process.env.FAKE_PATCH_FAILS;
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

test('the built-in plugins are the ones the image ships, in bundle order', () => {
  assert.equal(new Set(BUILTIN_PLUGINS).size, 12);
  assert.equal(BUILTIN_PLUGINS[0], 'dsh-no-official');
  assert.equal(BUILTIN_PLUGINS.at(-1), 'dsh-github-connector');
  assert.equal(new Set(CORE_PATCHES).size, 6);
});

test('a fresh profile gets every plugin, each linked to where dsh resolves its own packages', async () => {
  checkout(['dsh-brand', 'dsh-paths']);
  const result = await calls();

  assert.deepEqual(result, { added: ['@local/dsh-brand', '@local/dsh-paths'], failed: [], held: ['@local/dsh-brand', '@local/dsh-paths'] });
  const { dependencies, dsh } = profile();
  assert.deepEqual(dependencies, {
    '@local/dsh-brand': `link:${path.join(pluginsDir, 'plugins', 'dsh-brand')}`,
    '@local/dsh-paths': `link:${path.join(pluginsDir, 'plugins', 'dsh-paths')}`,
  });
  assert.deepEqual(dsh.profile.bundles.slice(-2), ['@local/dsh-brand', '@local/dsh-paths'], 'appended after dsh\'s own bundles, in order');
  const modules = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
  assert.equal(readlinkSync(path.join(pluginsDir, 'plugins', 'dsh-brand', 'node_modules')), modules);
  assert.equal(readlinkSync(path.join(pluginsDir, 'plugins', 'dsh-paths', 'node_modules')), modules);
});

test('a profile that holds them already is left alone, switched off or not', async () => {
  checkout(['dsh-brand', 'dsh-paths']);
  await calls();
  // The Plugins page switching a plugin off takes it out of the bundle list and keeps the link.
  const manifest = profile();
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== '@local/dsh-paths');
  write(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify(manifest));

  lines.length = 0;
  const result = await calls();
  assert.deepEqual(result, { added: [], failed: [], held: ['@local/dsh-brand', '@local/dsh-paths'] });
  assert.deepEqual(lines, [], 'dsh was not asked to install anything');
  assert.equal(profile().dsh.profile.bundles.includes('@local/dsh-paths'), false, 'and the switched-off plugin stays off');
});

test('a plugin under the same name from somewhere else is not replaced', async () => {
  checkout(['dsh-brand', 'dsh-paths']);
  const manifest = {
    dependencies: { '@local/dsh-brand': 'link:/own/plugins/dsh-brand' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@local/dsh-brand'] } },
  };
  write(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify(manifest));

  assert.deepEqual(await calls(), { added: ['@local/dsh-paths'], failed: [], held: ['@local/dsh-brand', '@local/dsh-paths'] });
  assert.equal(profile().dependencies['@local/dsh-brand'], 'link:/own/plugins/dsh-brand');
});

test('a plugin dsh refuses is reported with the reason, and the others still go in', async () => {
  checkout(['dsh-brand', 'dsh-paths']);
  process.env.FAKE_DSH_PLUGIN_REFUSES = 'dsh-brand';

  const result = await calls();
  assert.deepEqual(result.added, ['@local/dsh-paths']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].name, '@local/dsh-brand');
  assert.match(result.failed[0].reason, /refused by the test/);
  assert.ok(lines.some((line) => line.startsWith('info [@local/dsh-paths] + @local/dsh-paths')), "dsh's output is logged");
});

test('without a checkout nothing is installed and the home is not touched', async () => {
  assert.deepEqual(await calls(), { added: [], failed: [], held: [] });
  assert.equal(existsSync(home), false);
});

test('a listed plugin the checkout lacks is an error, not a silent gap', async () => {
  checkout(['dsh-brand']);
  await assert.rejects(calls(), /the plugins checkout has no plugin called dsh-paths/);
});

test('the core patches run in the documented order, and each reports what it found', async () => {
  checkout([]);
  assert.equal(await applyCorePatches({ pluginsDir, env: process.env, log }), true);
  assert.deepEqual(
    lines,
    CORE_PATCHES.map((script) => `info ${script}: already in place`),
  );
  assert.equal(await applyCorePatches({ pluginsDir: path.join(sandbox, 'none'), env: process.env, log }), false);
});

test('a patch that fails names the script and what it said', async () => {
  checkout([]);
  const second = path.join(pluginsDir, CORE_PATCHES[1]);
  process.env.FAKE_PATCH_FAILS = second;

  await assert.rejects(
    applyCorePatches({ pluginsDir, env: process.env, log }),
    new RegExp(`a core patch failed: .*${second.replaceAll('.', '\\.')} exited with status 1\\nError: expected exactly one known form$`),
  );
  // The first ran; the rest never started.
  assert.equal(lines.length, 1);
});

test('the commit of the checkout is read from where the build records it', () => {
  const file = path.join(sandbox, 'plugins-commit');
  assert.equal(pluginsCommit(file), null, 'no file');
  write(file, '00a14cc29d0f3fcb1bd0e4f2ec9e7d4e8c1a5b60\n');
  assert.equal(pluginsCommit(file), '00a14cc29d0f3fcb1bd0e4f2ec9e7d4e8c1a5b60');
});
