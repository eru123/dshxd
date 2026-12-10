// Loading plugin changes without a person at the console: the plugins checkout follows a branch,
// patched files go back to their originals when it moves, and dsh restarts through the control
// socket, either right away or once dsh-reload reports every session idle. The dshxd command
// reads and words what the socket answers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { createConsole } from '../admin/console.js';
import { describe as describeAnswer, parse } from '../bin/dshxd.js';
import { loadConfig } from '../lib/config.js';
import { controlRequest, listenControl } from '../lib/control.js';
import { createLaunchToken } from '../lib/launch-token.js';
import { BUILTIN_PLUGINS, CORE_PATCHES, checkoutCommit, describePlugins, pluginList, remoteCommit, restoreOriginals, updatePlugins } from '../lib/plugins.js';
import { createProxyServer } from '../lib/proxy.js';
import { createUpstream } from '../lib/upstream.js';
import { close, freePort, listen, quiet, until, writeStandIns } from './stand-ins.js';

const standIns = writeStandIns();
const sandbox = mkdtempSync(path.join(tmpdir(), 'dshxd-control-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const gitIn = (directory, ...args) =>
  execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim();

test('the checkout names its own plugins and patches, and a broken list is an error', () => {
  const checkout = path.join(sandbox, 'list');
  mkdirSync(checkout, { recursive: true });
  assert.deepEqual(pluginList(checkout), { plugins: BUILTIN_PLUGINS, corePatches: CORE_PATCHES, source: 'dshxd' });

  write(path.join(checkout, 'dshxd.json'), JSON.stringify({ plugins: ['dsh-a', 'dsh-b'], corePatches: ['core-patches/x.mjs'] }));
  assert.deepEqual(pluginList(checkout), { plugins: ['dsh-a', 'dsh-b'], corePatches: ['core-patches/x.mjs'], source: 'dshxd.json' });

  write(path.join(checkout, 'dshxd.json'), '{ "plugins": [');
  assert.throws(() => pluginList(checkout), /not valid JSON/);
  write(path.join(checkout, 'dshxd.json'), JSON.stringify({ plugins: [] , corePatches: ['x.mjs'] }));
  assert.throws(() => pluginList(checkout), /needs "plugins" and "corePatches"/);
  write(path.join(checkout, 'dshxd.json'), JSON.stringify({ plugins: ['../../etc'], corePatches: ['x.mjs'] }));
  assert.throws(() => pluginList(checkout), /outside the checkout/);
});

test('each listed plugin is described with its title and whether the profile has it on', () => {
  const checkout = path.join(sandbox, 'describe');
  const home = path.join(sandbox, 'describe-home');
  write(path.join(checkout, 'dshxd.json'), JSON.stringify({ plugins: ['dsh-a', 'dsh-b', 'dsh-c', 'dsh-gone'], corePatches: ['x.mjs'] }));
  for (const name of ['dsh-a', 'dsh-b', 'dsh-c']) write(path.join(checkout, 'plugins', name, 'package.json'), JSON.stringify({ name: `@local/${name}` }));
  write(path.join(checkout, 'plugins', 'dsh-a', 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Files' } }));
  write(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify({
    dependencies: { '@local/dsh-a': 'link:a', '@local/dsh-b': 'link:b' },
    dsh: { profile: { bundles: ['@local/dsh-a'] } },
  }));
  assert.deepEqual(describePlugins({ pluginsDir: checkout, home }), [
    { directory: 'dsh-a', name: '@local/dsh-a', title: 'Files', held: true, enabled: true },
    { directory: 'dsh-b', name: '@local/dsh-b', title: null, held: true, enabled: false },
    { directory: 'dsh-c', name: '@local/dsh-c', title: null, held: false, enabled: false },
    { directory: 'dsh-gone', name: null, title: null, held: false, enabled: false },
  ]);
  assert.deepEqual(describePlugins({ pluginsDir: path.join(sandbox, 'nothing'), home }).length, BUILTIN_PLUGINS.length, 'no checkout: the fallback list, none held');
});

test('the commit is read from the checkout, detached, on a branch, or from packed refs', () => {
  const checkout = path.join(sandbox, 'commit');
  const sha = 'a'.repeat(40);
  assert.equal(checkoutCommit(checkout), null);
  write(path.join(checkout, '.git', 'HEAD'), `${sha}\n`);
  assert.equal(checkoutCommit(checkout), sha);
  write(path.join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(checkout, '.git', 'packed-refs'), `# pack-refs\n${'b'.repeat(40)} refs/heads/main\n`);
  assert.equal(checkoutCommit(checkout), 'b'.repeat(40));
  write(path.join(checkout, '.git', 'refs', 'heads', 'main'), `${'c'.repeat(40)}\n`);
  assert.equal(checkoutCommit(checkout), 'c'.repeat(40));
});

test('patched files go back to their originals, and only where the patch scripts write', () => {
  const installDir = path.join(sandbox, 'restore');
  const dsh = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  const sidebar = path.join(dsh, 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar', 'lib', 'client.js');
  const html = path.join(dsh, 'dist', 'index.html');
  const dependency = path.join(dsh, 'node_modules', 'left-pad', 'index.js');
  for (const [file, patched, original] of [[sidebar, 'patched', 'pristine'], [html, '<b>', '<a>'], [dependency, 'theirs', 'theirs.orig']]) {
    write(file, patched);
    write(`${file}.orig`, original);
  }

  assert.equal(restoreOriginals(installDir), 2);
  assert.equal(readFileSync(sidebar, 'utf8'), 'pristine');
  assert.equal(readFileSync(html, 'utf8'), '<a>');
  assert.equal(existsSync(`${sidebar}.orig`), false, 'the next patch keeps a fresh copy');
  assert.equal(readFileSync(dependency, 'utf8'), 'theirs', "a dependency's files are not dsh's to restore");
  assert.equal(restoreOriginals(installDir), 0);
});

test('updating follows the branch, and refuses to throw away local changes unless forced', async () => {
  const origin = path.join(sandbox, 'origin');
  mkdirSync(origin);
  gitIn(origin, 'init', '-q', '-b', 'main');
  write(path.join(origin, 'README.md'), 'one\n');
  gitIn(origin, 'add', '.');
  gitIn(origin, 'commit', '-q', '-m', 'one');
  const first = gitIn(origin, 'rev-parse', 'HEAD');
  write(path.join(origin, 'README.md'), 'two\n');
  gitIn(origin, 'commit', '-q', '-am', 'two');
  const second = gitIn(origin, 'rev-parse', 'HEAD');

  // Laid down the way the image does it: one commit, detached.
  const checkout = path.join(sandbox, 'checkout');
  mkdirSync(checkout);
  gitIn(checkout, 'init', '-q');
  gitIn(checkout, 'remote', 'add', 'origin', `file://${origin}`);
  gitIn(checkout, 'fetch', '-q', '--depth', '1', 'origin', first);
  gitIn(checkout, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  assert.equal(checkoutCommit(checkout), first);

  write(path.join(checkout, 'README.md'), 'edited here\n');
  await assert.rejects(updatePlugins({ pluginsDir: checkout, ref: 'main', log: quiet }), /1 changed file\(s\), so it was not updated/);
  assert.equal(checkoutCommit(checkout), first);

  assert.deepEqual(
    (({ from, to }) => ({ from, to }))(await updatePlugins({ pluginsDir: checkout, ref: 'main', force: true, log: quiet })),
    { from: first, to: second },
  );
  assert.equal(readFileSync(path.join(checkout, 'README.md'), 'utf8'), 'two\n');

  // The page asks where the branch is without fetching.
  write(path.join(origin, 'README.md'), 'three\n');
  gitIn(origin, 'commit', '-q', '-am', 'three');
  gitIn(origin, 'tag', '-a', 'v3', '-m', 'v3');
  const third = gitIn(origin, 'rev-parse', 'HEAD');
  assert.equal(await remoteCommit({ pluginsDir: checkout, ref: 'main' }), third);
  assert.equal(await remoteCommit({ pluginsDir: checkout, ref: 'v3' }), third, 'an annotated tag names its commit');
  assert.equal(await remoteCommit({ pluginsDir: checkout, ref: 'nope' }), null);
  assert.equal(await remoteCommit({ pluginsDir: origin + '-none', ref: 'main' }), null);
  assert.equal(checkoutCommit(checkout), second, 'and nothing moved');
  await assert.rejects(updatePlugins({ pluginsDir: checkout, ref: '--upload-pack=x', log: quiet }), /is not a branch, tag or commit/);
  await assert.rejects(updatePlugins({ pluginsDir: origin + '-none', ref: 'main', log: quiet }), /is not a git checkout/);
});

test('the dshxd command reads its arguments and words the answers', () => {
  assert.deepEqual(parse(['restart']), { method: 'POST', path: '/v1/restart', body: { when: 'idle', reason: '' } });
  assert.deepEqual(parse(['restart', '--now', '--reason', 'new plugin']), { method: 'POST', path: '/v1/restart', body: { when: 'now', reason: 'new plugin' } });
  assert.deepEqual(parse(['restart', 'cancel']).path, '/v1/restart/cancel');
  assert.deepEqual(parse(['plugins', 'update', '--ref', 'dev', '--restart', 'now', '--json']).body, { ref: 'dev', force: false, restart: 'now' });
  assert.equal(parse([]).help, true);
  assert.throws(() => parse(['restart', '--soon']), /unknown option --soon/);
  assert.throws(() => parse(['reboot']), /unknown command "reboot"/);

  assert.match(describeAnswer(parse(['restart']), { ok: true, pending: { reason: '' } }), /once every session is idle, this one included/);
  assert.match(describeAnswer(parse(['restart']), { ok: false, error: 'no watcher' }), /^dshxd: no watcher$/);
  const update = parse(['plugins', 'update']);
  assert.match(describeAnswer(update, { ok: true, changed: false, ref: 'main', to: 'f'.repeat(40) }), /already at the newest commit of main \(fffffff\)/);
  assert.match(
    describeAnswer(update, { ok: true, changed: true, ref: 'main', from: 'a'.repeat(40), to: 'b'.repeat(40), restart: { ok: true, pending: {} } }),
    /moved from aaaaaaa to bbbbbbb on main\. dsh restarts once every session is idle\./,
  );
});

// The console, with dsh installed and running, its control socket open, and the proxy in front.
let admin;
let proxy;
let proxyPort;
let socketPath;
let closeControl;
let updates = [];
const once = new http.Agent({ keepAlive: false });

function page(pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxyPort, path: pathname, agent: once }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    }).on('error', reject);
  });
}

/** Opens a watch like dsh-reload does, and collects the restart states it is sent. */
function openWatch() {
  const frames = [];
  const req = http.request({ socketPath, path: '/v1/watch' });
  req.on('response', (res) => {
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (frame.startsWith('event: restart') && data) frames.push(JSON.parse(data.slice(6)));
      }
    });
  });
  req.on('error', () => {});
  req.end();
  return { frames, close: () => req.destroy() };
}

before(async () => {
  const installDir = path.join(sandbox, 'dsh');
  write(path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.5.0' }));
  mkdirSync(path.join(installDir, 'bin'), { recursive: true });
  copyFileSync(standIns.dsh, path.join(installDir, 'bin', 'dsh'));
  chmodSync(path.join(installDir, 'bin', 'dsh'), 0o755);
  socketPath = path.join(sandbox, 'run', 'control.sock');

  const dshPort = await freePort();
  const token = createLaunchToken();
  const upstream = createUpstream({ port: dshPort, halfCloseGraceMs: 100 });
  const config = {
    ...loadConfig({ DSH_PORT: String(dshPort), DSH_HOME: path.join(sandbox, 'home'), DSH_PLUGINS_DIR: path.join(sandbox, 'no-plugins'), DSHXD_SOCKET: socketPath }),
    installDir,
    workdir: path.join(sandbox, 'workspace'),
    startupTimeoutMs: 15_000,
  };
  const update = async ({ ref, force }) => {
    updates.push({ ref, force });
    return ref === 'same' ? { from: 'a'.repeat(40), to: 'a'.repeat(40) } : { from: 'a'.repeat(40), to: 'b'.repeat(40) };
  };
  const lookupRemote = async ({ ref }) => (ref === 'offline' ? null : 'c'.repeat(40));
  admin = createConsole({ config, upstream, token, log: quiet, env: process.env, npm: standIns.npm, bundledVersionFile: '/nonexistent', commit: null, update, lookupRemote });
  closeControl = await listenControl({ socketPath, handler: admin.control, log: quiet });
  proxy = createProxyServer({ config: {}, upstream, token, route: admin.route });
  proxyPort = await listen(proxy.server);
  assert.deepEqual(await admin.boot(), { ok: true });
});

after(async () => {
  await admin.shutdown();
  await closeControl();
  close(proxy.server);
  once.destroy();
});

const call = (method, pathname, body) => controlRequest(socketPath, method, pathname, body);

test('the socket is for root alone, and reports the plugins checkout and restart state', async () => {
  assert.equal(execFileSync('stat', ['-c', '%a', socketPath], { encoding: 'utf8' }).trim(), '600');
  const { status, body } = await call('GET', '/v1/state');
  assert.equal(status, 200);
  assert.equal(body.status, 'ready');
  assert.equal(body.plugins.ref, 'main');
  assert.equal(body.plugins.updatable, false);
  assert.deepEqual(body.restart, { pending: null, restarting: false, watchers: 0 });
});

test('dsh is told where the socket is', async () => {
  // The dsh stand-in answers every request with what it was started with. The real dsh passes
  // its environment on to the shell it runs, which is where the dshxd command reads it.
  const answer = await page('/api/anything');
  assert.equal(JSON.parse(answer.text).socket, socketPath);
  assert.equal(loadConfig({}).controlSocket, '/run/dshxd/control.sock');
  assert.equal(loadConfig({ DSHXD_SOCKET: '' }).controlSocket, '', 'an empty value switches it off');
});

test('"when idle" needs dsh-reload watching, and waits for it to ask', async () => {
  const refused = await call('POST', '/v1/restart', { when: 'idle' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /dsh-reload plugin is not loaded/);

  const watch = openWatch();
  assert.ok(await until(() => watch.frames.length === 1, 3000), 'the watch opens with the current state');
  const queued = await call('POST', '/v1/restart', { when: 'idle', reason: 'new plugin' });
  assert.equal(queued.status, 200);
  assert.equal(queued.body.pending.reason, 'new plugin');
  assert.ok(await until(() => watch.frames.at(-1)?.pending?.reason === 'new plugin', 3000), 'the watcher hears of it');
  assert.equal((await call('GET', '/v1/state')).body.status, 'ready', 'and nothing restarts on its own');

  assert.deepEqual((await call('POST', '/v1/restart/cancel', {})).body, { ok: true, cancelled: true });
  assert.ok(await until(() => watch.frames.at(-1)?.pending === null, 3000));
  assert.equal((await call('POST', '/v1/restart', { when: 'later' })).status, 400);
  watch.close();
});

test('"now" restarts after answering, and page loads meanwhile wait instead of landing on the console', async () => {
  const answer = await call('POST', '/v1/restart', { when: 'now', reason: 'test' });
  assert.deepEqual(answer.body, { ok: true, restarting: true });
  assert.ok(await until(() => admin.snapshot().restart.restarting, 3000), 'the restart begins');

  const waiting = await page('/');
  assert.equal(waiting.status, 503);
  assert.match(waiting.text, /Restarting the Harness/);
  assert.match(waiting.text, /fetch\('\/__health'/);

  assert.ok(await until(() => admin.snapshot().status === 'ready' && !admin.snapshot().restart.restarting, 15_000), 'dsh is back');
});

test('an update restarts dsh only when the commit moved, and remembers the branch it was given', async () => {
  updates = [];
  const same = await call('POST', '/v1/plugins/update', { ref: 'same', restart: 'now' });
  assert.equal(same.body.changed, false);
  assert.deepEqual(same.body.restart, { ok: true, skipped: true });

  const watch = openWatch();
  assert.ok(await until(() => watch.frames.length === 1, 3000));
  const moved = await call('POST', '/v1/plugins/update', { ref: 'dev' });
  assert.equal(moved.body.changed, true);
  assert.equal(moved.body.restart.pending.reason, 'plugins updated to bbbbbbb');
  assert.equal(admin.snapshot().plugins.ref, 'dev', 'the next update follows dev');
  await call('POST', '/v1/plugins/update', {});
  assert.deepEqual(updates.map((entry) => entry.ref), ['same', 'dev', 'dev']);

  assert.equal((await call('POST', '/v1/plugins/update', { restart: 'sometime' })).status, 400);
  await call('POST', '/v1/restart/cancel', {});
  watch.close();
});

test('unknown requests are refused', async () => {
  assert.equal((await call('GET', '/v1/nothing')).status, 404);
  assert.equal((await call('POST', '/v1/nothing', {})).status, 404);
});

test('the page gets uptime, the plugin list, where the branch is, and what happened', async () => {
  const state = admin.snapshot();
  assert.equal(state.status, 'ready');
  assert.ok(Date.now() - Date.parse(state.startedAt) < 60_000, 'when dsh became ready');
  assert.ok(Array.isArray(state.plugins.list));

  const remote = await page('/__admin/api/plugins/remote?refresh=1');
  const body = JSON.parse(remote.text);
  assert.equal(body.commit, 'c'.repeat(40));
  assert.equal(body.behind, false, 'without a known local commit nothing counts as behind');
  assert.equal(admin.snapshot().plugins.remote.commit, 'c'.repeat(40), 'and the state carries it');

  const texts = admin.snapshot().activity.map((entry) => entry.text);
  for (const expected of ['Restarted dsh', 'Restart waiting for idle sessions', 'Waiting restart cancelled', 'Plugins aaaaaaa to bbbbbbb']) {
    assert.ok(texts.includes(expected), `activity has "${expected}"`);
  }
  assert.ok(admin.snapshot().activity.every((entry) => ['ok', 'info', 'warn', 'error'].includes(entry.kind) && entry.at));
});
