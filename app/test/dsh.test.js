// Exercises the process manager against a stand-in for the dsh command that starts an HTTP
// listener, prints the same launch line dsh prints, and reports its environment and arguments.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { createLaunchToken } from '../lib/launch-token.js';
import { NO_TELEMETRY_PATCH, installedVersion, startDsh } from '../lib/dsh.js';
import { FAKE_DSH, freePort, quiet } from './stand-ins.js';

let sandbox;
let script;
const started = [];

function start(options) {
  const dsh = startDsh({ log: quiet, output: quiet, token: createLaunchToken(), ...options });
  started.push(dsh);
  return dsh;
}

before(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'dshxd-test-'));
  script = path.join(sandbox, 'fake-dsh.js');
  writeFileSync(script, FAKE_DSH);
  chmodSync(script, 0o755);
});

after(async () => {
  for (const dsh of started) await dsh.stop();
  rmSync(sandbox, { recursive: true, force: true });
});

test('dsh is started with the expected arguments and reports ready once it listens', async () => {
  const port = await freePort();
  const token = createLaunchToken();
  const cwd = path.join(sandbox, 'workspace', 'that', 'does', 'not', 'exist', 'yet');
  const dsh = start({ port, bin: script, args: ['--trusted-host', 'dsh.lan'], cwd, token });

  assert.equal(await dsh.ready(15_000), true, 'ready once the port answers');
  assert.equal(token.get(), 'fake-launch-token-1234567890', 'token read from the launch line');
  assert.ok(existsSync(cwd), 'workspace created');

  const state = await (await fetch(`http://127.0.0.1:${port}/`)).json();
  assert.deepEqual(state.args, ['web', '--patch', NO_TELEMETRY_PATCH, '--port', String(port), '--no-open', '--trusted-host', 'dsh.lan']);
  assert.equal(state.cwd, cwd);
});

test("telemetry is switched off for dsh, whatever the container's environment says", async () => {
  process.env.DSH_TELEMETRY_DISABLED = '';
  try {
    const port = await freePort();
    const dsh = start({ port, bin: script, cwd: sandbox });
    assert.equal(await dsh.ready(15_000), true);
    const state = await (await fetch(`http://127.0.0.1:${port}/`)).json();
    assert.equal(state.telemetry, '1', "dsh's own switch is set");
    // dsh takes its options right after the profile name, so the overlay goes before the rest.
    assert.deepEqual(state.args.slice(0, 3), ['web', '--patch', NO_TELEMETRY_PATCH]);
  } finally {
    delete process.env.DSH_TELEMETRY_DISABLED;
  }
});

test('ready waits for the launch line dsh prints after its port answers', async () => {
  process.env.FAKE_DSH_DELAY = '800';
  try {
    const token = createLaunchToken();
    const dsh = start({ port: await freePort(), bin: script, cwd: sandbox, token });
    assert.equal(await dsh.ready(15_000), true);
    assert.equal(token.get(), 'fake-launch-token-1234567890', 'the token is in hand before the proxy may take requests');
  } finally {
    delete process.env.FAKE_DSH_DELAY;
  }
});

test("the agent's process does not inherit the proxy password or the token", async () => {
  process.env.PROXY_PASSWORD = 'proxy-secret';
  process.env.PROXY_USERNAME = 'alice';
  process.env.DSH_TOKEN = 'manual-launch-token';
  try {
    const port = await freePort();
    const dsh = start({ port, bin: script, cwd: sandbox });
    assert.equal(await dsh.ready(15_000), true);
    const state = await (await fetch(`http://127.0.0.1:${port}/`)).json();
    assert.equal(state.password, null);
    assert.equal(state.username, null);
    assert.equal(state.token, null);
  } finally {
    delete process.env.PROXY_PASSWORD;
    delete process.env.PROXY_USERNAME;
    delete process.env.DSH_TOKEN;
  }
});

test('stop ends the process and the exit is reported', async () => {
  const port = await freePort();
  const dsh = start({ port, bin: script, cwd: sandbox });
  assert.equal(await dsh.ready(15_000), true);
  await dsh.stop();
  const { code, signal } = await dsh.exited;
  assert.ok(signal === 'SIGTERM' || code !== null, 'the process has ended');
  assert.equal(dsh.child.exitCode === null && dsh.child.signalCode === null, false);
});

test('a process that dies before listening is reported as not ready, with its exit code', async () => {
  process.env.FAKE_DSH_EXIT = '3';
  try {
    const began = Date.now();
    const dsh = start({ port: await freePort(), bin: script, cwd: sandbox });
    assert.equal(await dsh.ready(60_000), false);
    assert.ok(Date.now() - began < 10_000, 'it gives up when the process exits, not when the timeout passes');
    assert.deepEqual(await dsh.exited, { code: 3, signal: null });
  } finally {
    delete process.env.FAKE_DSH_EXIT;
  }
});

test('a process that never listens runs out the timeout', async () => {
  process.env.FAKE_DSH_HANG = '1';
  try {
    const dsh = start({ port: await freePort(), bin: script, cwd: sandbox });
    assert.equal(await dsh.ready(1200), false);
  } finally {
    delete process.env.FAKE_DSH_HANG;
  }
});

test('a command that cannot be started is reported as not ready', async () => {
  const dsh = start({ port: await freePort(), bin: path.join(sandbox, 'no-such-dsh'), cwd: sandbox });
  assert.equal(await dsh.ready(60_000), false);
  assert.deepEqual(await dsh.exited, { code: -1, signal: null });
});

test('installedVersion reads the installed package and tolerates its absence', () => {
  assert.equal(installedVersion(path.join(sandbox, 'missing')), null);
  const installDir = path.join(sandbox, 'dsh');
  const manifest = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(manifest, { recursive: true });
  assert.equal(installedVersion(installDir), null, 'no package yet');
  writeFileSync(path.join(manifest, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
  assert.equal(installedVersion(installDir), '0.2.2-rc.5');
});
