// The three steps the image takes with a dsh installation, together: telemetry out, the core
// patches in, the built-in plugins into the profile. Checks that each runs, that one failing
// does not stop the others, and that everything left undone comes back as a problem.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, test } from 'node:test';
import { customizeDsh } from '../lib/customize.js';
import { CORE_PATCHES } from '../lib/plugins.js';
import { quiet, writeStandIns } from './stand-ins.js';

const standIns = writeStandIns();
const COMMIT = '00a14cc29d0f3fcb1bd0e4f2ec9e7d4e8c1a5b60';
let sandbox;
let installDir;
let pluginsDir;
let home;
let lines;

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshxd-test-'));
  installDir = path.join(sandbox, 'dsh');
  pluginsDir = path.join(sandbox, 'plugins-checkout');
  home = path.join(sandbox, 'home');
  lines = [];
  // An installation holding telemetry, and a checkout holding one plugin and the six patches.
  const modules = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
  write(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
  write(path.join(modules, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
  write(path.join(modules, '@deepseek-ai', 'dsh-otel', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-otel' }));
  write(path.join(modules, '@deepseek-ai', 'dsh-otel', 'lib', 'index.js'), "import '@opentelemetry/api';");
  write(path.join(modules, '@opentelemetry', 'api', 'index.js'), 'module.exports = {};');
  write(path.join(pluginsDir, 'plugins', 'dsh-brand', 'package.json'), JSON.stringify({ name: '@local/dsh-brand' }));
  for (const script of CORE_PATCHES) write(path.join(pluginsDir, script), "console.log('already in place');");
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

const run = () =>
  customizeDsh({
    installDir,
    pluginsDir,
    home,
    dsh: standIns.dsh,
    env: process.env,
    commit: COMMIT,
    plugins: ['dsh-brand'],
    log: {
      info: (message) => lines.push(`info ${message}`),
      warn: (message) => lines.push(`warn ${message}`),
      error: (message) => lines.push(`error ${message}`),
    },
  });

test('telemetry goes, the patches run, and the plugins go into the profile', async () => {
  const result = await run();

  assert.deepEqual(result, { problems: [], plugins: { commit: COMMIT, held: 1 } });
  assert.equal(existsSync(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@opentelemetry')), false);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(home, 'profiles', 'web', 'package.json'), 'utf8')).dsh.profile.bundles,
    ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@local/dsh-brand'],
  );
  assert.ok(lines.includes('info removed 2 telemetry packages from dsh (0.0 MB)'), 'the removal is logged with its size');
  assert.ok(lines.includes('info branding patches applied to dsh'));
  assert.equal(lines.filter((line) => line.startsWith('error')).length, 0);
});

test('a step that fails is reported, and the others still run', async () => {
  // A package outside telemetry that loads it, and a patch that no longer applies.
  write(
    path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-new', 'lib', 'index.js'),
    "import '@opentelemetry/api';",
  );
  write(path.join(pluginsDir, CORE_PATCHES[0]), "console.error('Error: expected exactly one known form'); process.exit(1);");

  const result = await run();

  assert.equal(result.problems.length, 2);
  assert.match(result.problems[0], /the dsh installation in \S+ has code outside its telemetry packages that names one: @deepseek-ai\/dsh-new\/lib\/index\.js/);
  assert.match(
    result.problems[1],
    new RegExp(`^a core patch failed: .*${CORE_PATCHES[0].replaceAll('.', '\\.')} exited with status 1\\nError: expected exactly one known form$`),
  );
  assert.equal(existsSync(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@opentelemetry')), true, 'nothing was removed');
  assert.equal(result.plugins.held, 1, 'the plugin was still installed');
  assert.equal(lines.filter((line) => line.startsWith('error')).length, 2, 'each problem is logged as an error');
});

test('without a plugins checkout there is nothing to patch or install, and that is no problem', async () => {
  const result = await customizeDsh({ installDir, pluginsDir: path.join(sandbox, 'none'), home, dsh: standIns.dsh, env: process.env, log: quiet });

  assert.deepEqual(result, { problems: [], plugins: { commit: null, held: 0 } });
  assert.equal(existsSync(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@opentelemetry')), false, 'telemetry still goes');
  assert.equal(existsSync(home), false);
});
