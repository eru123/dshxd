// Lays down a small installation shaped like dsh's: three telemetry packages on OpenTelemetry,
// and other packages that mention them without loading them. Checks what removal takes, what it
// refuses to touch, and when it steps in.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { removeTelemetry } from '../lib/telemetry.js';

// dsh's own package sits at the prefix; everything it depends on sits under the package.
const MODULES = 'lib/node_modules/@deepseek-ai/dsh/node_modules';
const TELEMETRY = [
  '@deepseek-ai/dsh-otel',
  '@deepseek-ai/dsh-session-telemetry-otel',
  '@deepseek-ai/dsh-host-product-telemetry-otel',
  '@deepseek-ai/dsh-session-telemetry',
];
let sandbox;
let installDir;

function write(relative, content) {
  const file = path.join(installDir, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Bytes held by the files under each directory of `directories`. */
function bytesIn(directories) {
  const walk = (directory) =>
    readdirSync(directory, { withFileTypes: true }).reduce((sum, entry) => {
      const full = path.join(directory, entry.name);
      return sum + (entry.isDirectory() ? walk(full) : statSync(full).size);
    }, 0);
  return directories.reduce((sum, directory) => sum + walk(directory), 0);
}

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshxd-test-'));
  installDir = path.join(sandbox, 'dsh');
  write('lib/node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
  write('lib/node_modules/@deepseek-ai/dsh/lib/index.js', "import '@deepseek-ai/dsh-base';");
  for (const [name, source] of [
    ['@deepseek-ai/dsh-otel', "import '@opentelemetry/api';"],
    // The last one is the seam the OTel exporter is built on, and nothing else loads it.
    ['@deepseek-ai/dsh-session-telemetry-otel', "import '@deepseek-ai/dsh-session-telemetry'; import '@opentelemetry/sdk-logs';"],
    ['@deepseek-ai/dsh-session-telemetry', 'export const capture = () => {};'],
    ['@deepseek-ai/dsh-host-product-telemetry-otel', "import '@opentelemetry/otlp-transformer';"],
  ]) {
    write(`${MODULES}/${name}/package.json`, JSON.stringify({ name }));
    write(`${MODULES}/${name}/lib/index.js`, source);
  }
  for (const scope of ['api', 'core']) write(`${MODULES}/@opentelemetry/${scope}/index.js`, 'module.exports = {};');
  // dsh's own base package names the telemetry packages in three places, none of which loads them.
  write(
    `${MODULES}/@deepseek-ai/dsh-base/package.json`,
    JSON.stringify({ name: '@deepseek-ai/dsh-base', dependencies: { '@deepseek-ai/dsh-otel': '0.2.2-rc.5' } }),
  );
  write(`${MODULES}/@deepseek-ai/dsh-base/cordis.patch.yml`, "- id: otel\n  name: '@deepseek-ai/dsh-otel'\n");
  write(`${MODULES}/@deepseek-ai/dsh-base/lib/index.js`, 'const TELEMETRY_ROW_ID = "session-telemetry-otel";');
  // The browser half of the product analytics is not telemetry's to remove: client code loads it.
  write(`${MODULES}/@deepseek-ai/dsh-client-product-analytics/lib/index.js`, 'export const report = () => {};');
  write(`${MODULES}/@deepseek-ai/dsh-web-app/lib/client.js`, "import '@deepseek-ai/dsh-client-product-analytics';");
  write(`${MODULES}/other/lib/index.js`, "console.log('nothing to do with telemetry');");
  write(`${MODULES}/other/types/index.d.ts`, "declare module '@opentelemetry/api' {}");
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

test('the telemetry packages go, and the packages that only name them stay', async () => {
  const gone = [...TELEMETRY.map((name) => path.join(installDir, MODULES, name)), path.join(installDir, MODULES, '@opentelemetry')];
  const size = bytesIn(gone);
  const { removed, bytes } = await removeTelemetry(installDir);

  assert.deepEqual(removed.sort(), [
    '@deepseek-ai/dsh-host-product-telemetry-otel',
    '@deepseek-ai/dsh-otel',
    '@deepseek-ai/dsh-session-telemetry',
    '@deepseek-ai/dsh-session-telemetry-otel',
    '@opentelemetry/api',
    '@opentelemetry/core',
  ]);
  assert.equal(bytes, size, 'the size of what was removed');
  for (const directory of gone) assert.equal(existsSync(directory), false, `${path.relative(installDir, directory)} is gone`);

  // Dependency entries, patch rows, row ids and type declarations are not code that loads them.
  for (const kept of ['@deepseek-ai/dsh-base/package.json', '@deepseek-ai/dsh-base/cordis.patch.yml', '@deepseek-ai/dsh-base/lib/index.js',
    '@deepseek-ai/dsh-client-product-analytics/lib/index.js', '@deepseek-ai/dsh-web-app/lib/client.js', 'other/lib/index.js', 'other/types/index.d.ts']) {
    assert.equal(existsSync(path.join(installDir, MODULES, kept)), true, `${kept} stays`);
  }
});

test('a second run has nothing left to do', async () => {
  await removeTelemetry(installDir);
  assert.deepEqual(await removeTelemetry(installDir), { removed: [], bytes: 0 });
});

test('code elsewhere that loads a telemetry package stops the removal', async () => {
  write(`${MODULES}/@deepseek-ai/dsh-new/lib/index.js`, "const api = require('@opentelemetry/api');");

  await assert.rejects(
    removeTelemetry(installDir),
    /the dsh installation in \S+ has code outside its telemetry packages that names one: @deepseek-ai\/dsh-new\/lib\/index\.js\. The telemetry packages were left in place\./,
  );
  for (const name of [...TELEMETRY, '@opentelemetry/api']) {
    assert.equal(existsSync(path.join(installDir, MODULES, name)), true, `${name} was not touched`);
  }
});

test('an installation without telemetry, or without anything at all, is left alone', async () => {
  await removeTelemetry(installDir);
  assert.deepEqual(await removeTelemetry(installDir), { removed: [], bytes: 0 });
  assert.deepEqual(await removeTelemetry(path.join(sandbox, 'never-existed')), { removed: [], bytes: 0 });
});

test('run as a command on an installation that holds none, it says so and fails', () => {
  const { stdout, status } = spawnSync(process.execPath, [fileURLToPath(new URL('../lib/telemetry.js', import.meta.url)), sandbox], { encoding: 'utf8' });
  assert.equal(stdout, 'telemetry: removed 0 packages, 0.0 MB\n');
  assert.equal(status, 1, 'a build that removed nothing must not pass');
});

test('run as a command, it reports what it removed', () => {
  const { stdout } = spawnSync(process.execPath, [fileURLToPath(new URL('../lib/telemetry.js', import.meta.url)), installDir], { encoding: 'utf8' });
  assert.match(stdout, /^telemetry: removed 6 packages, 0\.0 MB\n$/);
});
