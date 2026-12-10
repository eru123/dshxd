import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { fetchVersions, installDsh, runCommand, validRegistry, validVersionSpec } from '../lib/npm.js';
import { writeStandIns } from './stand-ins.js';

const standIns = writeStandIns();
const node = process.execPath;

before(() => {
  // The npm stand-in lays the dsh stand-in down as the installed command.
  process.env.FAKE_DSH_SCRIPT = standIns.dsh;
});

test('a version is a dist-tag or an exact version, and nothing that could steer npm', () => {
  for (const value of ['latest', 'next', 'alpha', '0.2.2-rc.5', '1.2.3', '2.0.0-beta.1', '1.0.0+build.5']) {
    assert.equal(validVersionSpec(value), true, value);
  }
  for (const value of ['', '--registry=evil', 'latest --registry=evil', '-latest', 'file:/etc', '../dsh', 'a/b', 'latest;id', 'latest\nx', 'git+https://x', 'x'.repeat(65), undefined, 42]) {
    assert.equal(validVersionSpec(value), false, String(value));
  }
});

test('a registry is an http(s) URL without credentials', () => {
  for (const value of ['https://registry.npmjs.org/', 'http://mirror.lan:8080/npm', 'https://registry.npmmirror.com']) {
    assert.equal(validRegistry(value), true, value);
  }
  for (const value of ['', 'registry.npmjs.org', 'ftp://registry.npmjs.org', 'https://user:secret@registry.npmjs.org', 'javascript:alert(1)']) {
    assert.equal(validRegistry(value), false, value);
  }
});

test('runCommand streams the output as lines and resolves on status 0', async () => {
  const lines = [];
  await runCommand(
    node,
    ['-e', 'console.log("out one"); console.error("err two\\npartial "); process.stdout.write("no newline at end");'],
    { onLine: (line) => lines.push(line) },
  );
  assert.deepEqual(lines.sort(), ['err two', 'no newline at end', 'out one', 'partial ']);
});

test('runCommand rejects with the status, or the signal, that ended the command', async () => {
  await assert.rejects(runCommand(node, ['-e', 'process.exit(3)'], {}), /exited with status 3/);
  await assert.rejects(runCommand(node, ['-e', 'process.kill(process.pid, "SIGKILL")'], {}), /was killed by SIGKILL/);
  await assert.rejects(runCommand('/no/such/command', [], {}), /cannot run \/no\/such\/command/);
});

test('runCommand gives up after the timeout', async () => {
  const began = Date.now();
  await assert.rejects(runCommand(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 }), /was killed by SIGKILL/);
  assert.ok(Date.now() - began < 5000);
});

test('runCommand ends when the command exits, even if a child of it keeps the pipes open', async () => {
  const began = Date.now();
  // "close" would wait for sleep; "exit" does not.
  await runCommand('sh', ['-c', 'sleep 5 >/dev/null 2>&1 & echo done'], {});
  assert.ok(Date.now() - began < 3000);
});

test('fetchVersions reads the dist-tags and the version list', async () => {
  const versions = await fetchVersions({ registry: 'https://registry.example/', npm: standIns.npm });
  assert.equal(versions.error, null);
  assert.equal(versions.distTags.latest, '2.0.0');
  assert.equal(versions.distTags._fromRegistry, 'https://registry.example/', 'the registry reaches npm');
  assert.deepEqual(versions.list, ['1.0.0', '2.0.0', '2.1.0-rc.1']);
});

test('runCommand keeps the failing command\'s own error output', async () => {
  await assert.rejects(
    runCommand(node, ['-e', 'console.error("npm error code E404"); console.error("npm error not found"); process.exit(1)'], {}),
    (error) => error.message === `${node} -e exited with status 1\nnpm error code E404\nnpm error not found`,
  );
});

test('fetchVersions reports a registry it cannot reach instead of throwing', async () => {
  process.env.FAKE_NPM_VIEW_FAILS = '1';
  try {
    const versions = await fetchVersions({ registry: 'https://registry.example/', npm: standIns.npm });
    assert.equal(versions.distTags, null);
    assert.deepEqual(versions.list, []);
    assert.match(versions.error, /network unreachable/);
  } finally {
    delete process.env.FAKE_NPM_VIEW_FAILS;
  }
});

test('installDsh installs into the prefix, streams npm output, and reports what was installed', async () => {
  const installDir = path.join(standIns.directory, 'install');
  const lines = [];
  const installed = await installDsh({
    installDir,
    version: 'latest',
    registry: 'https://mirror.example/npm/',
    allowScripts: 'node-pty,koffi',
    npm: standIns.npm,
    onLine: (line) => lines.push(line),
  });

  assert.equal(installed, '2.0.0', 'the dist-tag resolved to a version');
  assert.equal(JSON.parse(readFileSync(path.join(installDir, 'lib/node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version, '2.0.0');
  assert.equal(readFileSync(path.join(installDir, 'bin', 'dsh'), 'utf8'), readFileSync(standIns.dsh, 'utf8'), 'the command is linked');

  const invocation = lines[0];
  assert.match(invocation, /^fake npm: install -g --prefix \S+\/install --no-audit --no-fund /);
  assert.match(invocation, /--allow-scripts=node-pty,koffi --strict-allow-scripts @deepseek-ai\/dsh@latest \(registry https:\/\/mirror\.example\/npm\/\)/);
  assert.deepEqual(lines.slice(1), ['step 1/3', 'step 2/3', 'step 3/3']);
});

test('installDsh refuses a version that is not a dist-tag or a version before running npm', async () => {
  await assert.rejects(installDsh({ installDir: '/unused', version: '--registry=evil', registry: '', allowScripts: '', npm: standIns.npm }), /not a dist-tag or a version/);
});

test('installDsh reports a failed install with npm\'s own error output', async () => {
  process.env.FAKE_NPM_INSTALL_FAILS = '1';
  try {
    await assert.rejects(
      installDsh({ installDir: path.join(standIns.directory, 'failed'), version: '9.9.9', registry: '', allowScripts: '', npm: standIns.npm }),
      /no version matches @deepseek-ai\/dsh@9\.9\.9/,
    );
  } finally {
    delete process.env.FAKE_NPM_INSTALL_FAILS;
  }
});
