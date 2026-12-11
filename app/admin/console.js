// The admin console: decides which dsh version is installed, runs it, and sits in front of it
// with the proxy. It keeps running when dsh is not installed or has stopped, so the page at
// /__admin/ can always fix that.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { customizeDsh } from '../lib/customize.js';
import { createLogger } from '../lib/log.js';
import { installedVersion, startDsh } from '../lib/dsh.js';
import { DEFAULT_REGISTRY, fetchVersions, installDsh, validRegistry, validVersionSpec } from '../lib/npm.js';
import { checkoutCommit, describePlugins, isCheckout, pluginsCommit, remoteCommit, updatePlugins } from '../lib/plugins.js';
import { pathnameOf, readJson, sendJson, serveHealth } from '../lib/http.js';
import { isDocumentRequest } from '../lib/upstream.js';

const PAGE = new URL('./index.html', import.meta.url);
// How long the list of available versions is reused before the registry is asked again.
const VERSIONS_CACHE_MS = 5 * 60_000;
// How often an idle event stream says something, so a proxy in front does not close it.
const PING_MS = 20_000;
// How long a look at the plugins' origin is reused.
const REMOTE_CACHE_MS = 5 * 60_000;

// Shown in place of dsh while it restarts. It asks the console when dsh is back and then loads
// the page that was asked for. The text is dsh's own word for itself in this image.
const WAITING_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Restarting</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;
font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:Canvas;color:CanvasText}
main{text-align:center;padding:24px}p{margin:6px 0;opacity:.7}
i{display:inline-block;width:18px;height:18px;border:2px solid currentColor;border-right-color:transparent;
border-radius:50%;animation:r .8s linear infinite;vertical-align:-3px;margin-right:8px}
@keyframes r{to{transform:rotate(1turn)}}</style></head><body><main>
<h1 style="font-size:18px;margin:0 0 6px"><i></i>Restarting the Harness</h1>
<p>It loads changed plugins and comes back in a few seconds.</p>
<p>This page reloads by itself.</p></main><script>
const wait = () => fetch('/__health', { cache: 'no-store' }).then((r) => r.json()).then((h) => {
  if (h.dsh === 'ready') location.reload(); else setTimeout(wait, 1500);
}).catch(() => setTimeout(wait, 1500));
setTimeout(wait, 1000);
</script></body></html>`;

function readSettings(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * A cross-site page must not be able to talk this console into installing a package. It cannot
 * send JSON without a CORS preflight, which this server never approves, and browsers label
 * cross-site requests themselves.
 */
function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (req.headers['sec-fetch-site'] === undefined && req.headers.origin !== undefined) {
    let authority;
    try {
      authority = new URL(req.headers.origin).host;
    } catch {
      return false;
    }
    if (authority !== req.headers.host) return false;
  }
  return /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
}

export function createConsole({
  config,
  upstream,
  token,
  log = createLogger('dshxd'),
  env = process.env,
  npm = 'npm',
  bundledVersionFile = '/app/dsh-version',
  // The commit of eru123/dsh-plugins the image was built from.
  commit = pluginsCommit(),
  // Moves the plugins checkout; replaced in tests.
  update = updatePlugins,
  // Asks the checkout's origin where a branch is; replaced in tests.
  lookupRemote = remoteCommit,
}) {
  const dshBin = path.join(config.installDir, 'bin', 'dsh');
  const settingsFile = path.join(config.installDir, '.dshxd', 'state.json');
  const output = createLogger('dsh');

  // Settings that outlive the container
  let settings = readSettings(settingsFile);
  // The page's choice comes first, then the NPM_CONFIG_REGISTRY the container was started with.
  const effectiveRegistry = () => `${(settings.registry || config.registry || DEFAULT_REGISTRY).replace(/\/+$/, '')}/`;
  const registryInfo = () => ({
    default: config.registry || DEFAULT_REGISTRY,
    saved: settings.registry ?? null,
    effective: effectiveRegistry(),
  });
  function persist() {
    mkdirSync(path.dirname(settingsFile), { recursive: true });
    // Written beside the real file and renamed over it, so an interruption leaves the old settings whole.
    writeFileSync(`${settingsFile}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
    renameSync(`${settingsFile}.tmp`, settingsFile);
  }

  // What happened, newest first, for the page: restarts, installs, plugin updates. Kept beside
  // the settings so it outlives the container, and short.
  const activityFile = path.join(config.installDir, '.dshxd', 'activity.json');
  const ACTIVITY_LIMIT = 40;
  let activity = [];
  try {
    const stored = JSON.parse(readFileSync(activityFile, 'utf8'));
    if (Array.isArray(stored)) activity = stored.slice(0, ACTIVITY_LIMIT);
  } catch {
    // Nothing recorded yet.
  }
  /** Records one event. `kind` is ok, info, warn or error; `text` says what, `detail` how. */
  function record(kind, text, detail = '') {
    const entry = { at: new Date().toISOString(), kind, text, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) };
    activity = [entry, ...activity].slice(0, ACTIVITY_LIMIT);
    try {
      mkdirSync(path.dirname(activityFile), { recursive: true });
      writeFileSync(`${activityFile}.tmp`, `${JSON.stringify(activity, null, 1)}\n`);
      renameSync(`${activityFile}.tmp`, activityFile);
    } catch (error) {
      log.warn(`activity could not be saved: ${error.message}`);
    }
    broadcast('activity', entry);
  }

  // The dsh version the image was built with. It lives outside the install directory, which is
  // usually a volume holding whatever was installed last.
  let bundled = null;
  try {
    bundled = readFileSync(bundledVersionFile, 'utf8').trim() || null;
  } catch {
    // Not running from an image build.
  }

  // The dsh process
  // "not installed" | "stopped" | "starting" | "ready"
  let status = installedVersion(config.installDir) === null ? 'not installed' : 'stopped';
  let dsh = null;
  let booting = null;
  let closing = false;
  // When the running dsh became ready, for the page's uptime.
  let startedAt = null;
  // dsh and its plugins learn where the control socket is from DSHXD_SOCKET, and its shell can
  // run the dshxd command with it.
  const dshEnvironment = {
    ...env,
    PATH: `${path.dirname(dshBin)}:${env.PATH || ''}`,
    ...(config.controlSocket ? { DSHXD_SOCKET: config.controlSocket } : {}),
    ...(config.browserSocket ? { DSH_BROWSER_SOCKET: config.browserSocket } : {}),
  };

  // The plugins checkout. It is a git checkout on a volume in the image, so its commit can move
  // while the container runs; the commit the image was built from is the fallback.
  const pluginsCommitNow = () => checkoutCommit(config.pluginsDir) ?? commit;
  const pluginsInfo = () => ({
    dir: config.pluginsDir,
    commit: pluginsCommitNow(),
    image: commit,
    updatable: isCheckout(config.pluginsDir),
    ref: settings.pluginsRef ?? config.pluginsRef,
    patched: settings.patchedCommit ?? null,
  });

  // What the image does to dsh before it starts, as of the last start: the plugins the profile
  // holds, and anything that could not be done. Null until dsh was started once.
  const customization = { plugins: null, problems: [] };

  /** The image's own changes to dsh and its profile. A step that fails is shown, not fatal. */
  async function prepare() {
    try {
      const current = pluginsCommitNow();
      // A checkout that moved since the last start may carry edited patch scripts, which need
      // dsh's files as they were before the older scripts ran.
      const restore = current !== null && settings.patchedCommit !== undefined && settings.patchedCommit !== current;
      const { problems, plugins } = await customizeDsh({
        installDir: config.installDir,
        pluginsDir: config.pluginsDir,
        home: config.home,
        dsh: dshBin,
        env: dshEnvironment,
        log,
        commit: current,
        restore,
      });
      customization.plugins = plugins.held;
      customization.problems = problems;
      if (current !== null && settings.patchedCommit !== current) {
        settings.patchedCommit = current;
        persist();
      }
    } catch (error) {
      customization.problems = [error.message];
      log.error(`dsh was not prepared: ${error.message}`);
    }
  }

  // Forgets `started` if it is still the current process. Returns whether it was.
  function release(started) {
    if (dsh !== started) return false;
    dsh = null;
    startedAt = null;
    status = 'stopped';
    token.reset();
    // Everything the pool still holds went to the process that is on its way out.
    upstream.reset();
    return true;
  }

  async function bootOnce() {
    if (closing) return { ok: false, reason: 'shutting down' };
    if (dsh) return { ok: true };
    if (!existsSync(dshBin)) return { ok: false, reason: 'dsh is not installed' };

    token.reset();
    status = 'starting';
    await prepare();
    // The console may have been told to shut down meanwhile, and a start takes long enough.
    if (closing) {
      status = 'stopped';
      return { ok: false, reason: 'shutting down' };
    }
    let started;
    try {
      started = startDsh({
        port: config.dshPort,
        bin: dshBin,
        args: config.dshArgs,
        cwd: config.workdir,
        token,
        log,
        output,
        env: dshEnvironment,
      });
    } catch (error) {
      status = 'stopped';
      return { ok: false, reason: error.message };
    }
    dsh = started;
    started.exited.then(({ code, signal }) => {
      if (release(started)) {
        log.warn(`dsh exited (code ${code}, signal ${signal ?? 'none'}); /__admin/ can start it again`);
        record('error', 'dsh stopped on its own', `exit code ${code}${signal ? `, signal ${signal}` : ''}`);
      }
    });

    const seconds = config.startupTimeoutMs / 1000;
    if (!(await started.ready(config.startupTimeoutMs))) {
      // Or it was stopped while starting, which is not a failure and needs no complaint.
      if (!release(started)) {
        await started.stop();
        return { ok: false, reason: 'dsh was stopped while starting' };
      }
      await started.stop();
      log.error(`dsh did not start listening within ${seconds} seconds`);
      return { ok: false, reason: `dsh did not start listening within ${seconds} seconds` };
    }
    if (dsh !== started) return { ok: false, reason: 'dsh was stopped while starting' };

    status = 'ready';
    startedAt = new Date().toISOString();
    log.info(`dsh ${installedVersion(config.installDir) ?? 'unknown version'} is listening on ${upstream.origin}`);
    return { ok: true };
  }

  function boot() {
    // Callers that arrive while a start is under way share it instead of spawning a second process.
    if (!booting) {
      booting = bootOnce().finally(() => {
        booting = null;
      });
    }
    return booting;
  }

  async function stop() {
    const current = dsh;
    dsh = null;
    startedAt = null;
    status = installedVersion(config.installDir) === null ? 'not installed' : 'stopped';
    token.reset();
    upstream.reset();
    await current?.stop();
  }

  // True from the moment a restart begins until dsh answers again. Page loads meanwhile get a
  // page that waits, instead of the console.
  let restarting = false;

  async function restart(reason = 'from the console') {
    restarting = true;
    pending = null;
    announce();
    try {
      if (booting) await booting;
      await stop();
      const result = await boot();
      if (result.ok) record('ok', 'Restarted dsh', reason);
      else record('error', 'dsh did not come back after a restart', result.reason);
      return result;
    } finally {
      restarting = false;
    }
  }

  // Restart requests. A request to restart "when idle" waits for dsh-reload, the plugin inside
  // dsh that can see whether any session is busy. It keeps a watch open on the control socket,
  // learns of the request there, and asks for the restart itself once every session is idle.
  let pending = null;
  const watchers = new Set();
  const restartState = () => ({ pending, restarting, watchers: watchers.size });
  const announce = () => {
    const frame = `event: restart\ndata: ${JSON.stringify(restartState())}\n\n`;
    for (const res of watchers) res.write(frame);
  };

  /**
   * Asks for a restart. `when` is "now", or "idle" to leave the moment to dsh-reload. Resolves
   * to what was done; a restart "now" happens after the answer, so the caller hears it even when
   * the caller is dsh itself.
   */
  function requestRestart({ when = 'idle', reason = '' } = {}) {
    reason = String(reason).slice(0, 200);
    if (status === 'not installed') return { ok: false, status: 409, error: 'dsh is not installed' };
    if (when === 'now') {
      if (restarting) return { ok: true, restarting: true };
      log.info(`restart requested${reason ? `: ${reason}` : ''}`);
      setTimeout(() => restart(reason || 'asked for right away').catch((error) => log.error(`restart failed: ${error.message}`)), 250);
      return { ok: true, restarting: true };
    }
    if (when !== 'idle') return { ok: false, status: 400, error: 'when must be "now" or "idle"' };
    if (status !== 'ready' || watchers.size === 0) {
      return {
        ok: false,
        status: 409,
        error: 'nothing in dsh is watching for restart requests (the dsh-reload plugin is not loaded), so a restart can only be "now"',
      };
    }
    pending = { reason, requestedAt: new Date().toISOString() };
    log.info(`restart requested for when dsh is idle${reason ? `: ${reason}` : ''}`);
    record('info', 'Restart waiting for idle sessions', reason);
    announce();
    return { ok: true, pending };
  }

  function cancelRestart() {
    const had = pending !== null;
    pending = null;
    if (had) record('warn', 'Waiting restart cancelled');
    announce();
    return { ok: true, cancelled: had };
  }

  /** An event stream of restart state for dsh-reload. Its first frame is the current state. */
  function watch(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`retry: 2000\n\nevent: restart\ndata: ${JSON.stringify(restartState())}\n\n`);
    watchers.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
    res.on('close', () => {
      clearInterval(ping);
      watchers.delete(res);
    });
  }

  // Where the followed branch is on the checkout's origin, asked at most every few minutes.
  let remote = null;
  async function remoteState(force) {
    const ref = settings.pluginsRef ?? config.pluginsRef;
    const fresh = remote && remote.ref === ref && Date.now() - remote.checkedAt < REMOTE_CACHE_MS;
    if (!force && fresh) return remote;
    const commit = await lookupRemote({ pluginsDir: config.pluginsDir, ref, env: dshEnvironment });
    const current = pluginsCommitNow();
    remote = { ref, commit, checkedAt: Date.now(), behind: commit !== null && current !== null && commit !== current };
    return remote;
  }

  // Updating the plugins checkout
  let updating = false;
  /**
   * Moves the checkout to the newest commit of `ref` and, unless `restart` is "none", restarts
   * dsh so it loads them: "idle" waits for dsh-reload, and falls back to telling the caller when
   * nothing watches. Saves `ref` as the one to follow.
   */
  async function updateCheckout({ ref, force = false, restart: when = 'idle' } = {}) {
    if (updating) return { ok: false, status: 409, error: 'the plugins are already being updated' };
    if (job.running) return { ok: false, status: 409, error: 'a dsh install is running' };
    if (!['idle', 'now', 'none'].includes(when)) return { ok: false, status: 400, error: 'restart must be "idle", "now" or "none"' };
    const target = String(ref || settings.pluginsRef || config.pluginsRef).trim();
    updating = true;
    try {
      const result = await update({ pluginsDir: config.pluginsDir, ref: target, force: Boolean(force), env: dshEnvironment, log });
      if (ref && settings.pluginsRef !== target) {
        settings.pluginsRef = target;
        persist();
      }
      const changed = result.from !== result.to;
      if (changed) record('info', `Plugins ${String(result.from ?? 'unknown').slice(0, 7)} to ${String(result.to).slice(0, 7)}`, `on ${target}`);
      remote = null;
      let restarted = { ok: true, skipped: true };
      if (changed && when !== 'none') {
        restarted = requestRestart({ when, reason: `plugins updated to ${String(result.to).slice(0, 7)}` });
      }
      return { ok: true, ref: target, from: result.from, to: result.to, changed, restart: restarted };
    } catch (error) {
      record('error', 'Plugin update failed', error.message);
      return { ok: false, status: 400, error: error.message };
    } finally {
      updating = false;
    }
  }

  // The event stream
  const streams = new Set();
  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of streams) res.write(frame);
  };
  // npm's output goes to the page and to the container log, so both stay useful without the other.
  const emit = (line) => {
    log.info(`[npm] ${line}`);
    broadcast('log', { line });
  };

  // Installing a version
  const job = { running: false, version: null, ok: null, done: false };
  let installing = null;

  async function runInstall(version) {
    const abort = new AbortController();
    job.running = true;
    job.version = version;
    job.ok = null;
    job.done = false;
    installing = abort;
    broadcast('start', { version });
    emit(`installing @deepseek-ai/dsh@${version} from ${effectiveRegistry()}`);

    // dsh is stopped first: npm replaces its package underneath it while it installs.
    if (booting) await booting;
    await stop();
    try {
      const installed = await installDsh({
        installDir: config.installDir,
        version,
        registry: effectiveRegistry(),
        allowScripts: config.allowScripts,
        env,
        npm,
        signal: abort.signal,
        onLine: emit,
      });
      settings.requestedVersion = version;
      settings.installedAt = new Date().toISOString();
      persist();
      job.ok = true;
      emit(`installed dsh ${installed}`);
      record('ok', `Installed dsh ${installed}`, `asked for ${version}`);
      broadcast('done', { ok: true, version: installed });
    } catch (error) {
      job.ok = false;
      emit(`error: ${error.message}`);
      record('error', `Install of dsh ${version} failed`, error.message.split('\n')[0]);
      // Whatever was installed before is still on disk, so it goes back up.
      broadcast('done', { ok: false, version: null });
    }
    broadcast('boot', await boot());
    installing = null;
    job.running = false;
    job.done = true;
  }

  // Available versions
  let cache = { registry: null, at: 0, data: null };
  async function versions(force) {
    const registry = effectiveRegistry();
    const fresh = cache.registry === registry && Date.now() - cache.at < VERSIONS_CACHE_MS;
    if (!force && fresh && cache.data) return cache.data;
    const data = await fetchVersions({ registry, env, npm });
    // A failed lookup is not worth remembering for five minutes.
    if (data.error === null) cache = { registry, at: Date.now(), data };
    return data;
  }

  function snapshot() {
    return {
      installed: installedVersion(config.installDir),
      requested: settings.requestedVersion ?? null,
      installedAt: settings.installedAt ?? null,
      bundled,
      status,
      install: { ...job },
      registry: registryInfo(),
      customization: { commit: pluginsCommitNow(), ...customization },
      plugins: { ...pluginsInfo(), updating, list: describePlugins({ pluginsDir: config.pluginsDir, home: config.home }), remote },
      restart: restartState(),
      startedAt,
      activity,
    };
  }

  // The API behind the page
  async function api(req, res) {
    const url = new URL(req.url, 'http://dshxd.invalid');
    const endpoint = `${req.method} ${url.pathname}`;

    if (endpoint === 'GET /__admin/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      streams.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
      res.on('close', () => {
        clearInterval(ping);
        streams.delete(res);
      });
      return;
    }
    if (endpoint === 'GET /__admin/api/state') {
      const refresh = url.searchParams.get('refresh') === '1';
      return sendJson(res, 200, { ...snapshot(), versions: await versions(refresh) });
    }
    if (endpoint === 'GET /__admin/api/plugins/remote') {
      return sendJson(res, 200, await remoteState(url.searchParams.get('refresh') === '1'));
    }
    if (endpoint === 'GET /__admin/api/versions') {
      const refresh = url.searchParams.get('refresh') === '1';
      return sendJson(res, 200, await versions(refresh));
    }

    // Everything below changes the installation, so it is POST with same-origin JSON only.
    if (req.method !== 'POST') {
      const changesSomething = ['/__admin/api/registry', '/__admin/api/install', '/__admin/api/restart', '/__admin/api/restart/cancel', '/__admin/api/plugins/update'].includes(url.pathname);
      const error = changesSomething ? 'this endpoint needs a POST request' : 'unknown endpoint';
      return sendJson(res, changesSomething ? 405 : 404, { error });
    }
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'expected a same-origin request with a JSON body' });
    const body = await readJson(req);

    if (url.pathname === '/__admin/api/registry') {
      const value = String(body.registry ?? '').trim().replace(/\/+$/, '');
      if (value !== '' && !validRegistry(value)) {
        return sendJson(res, 400, { error: 'the registry must be an http:// or https:// URL' });
      }
      if (value === '') delete settings.registry;
      else settings.registry = value;
      persist();
      return sendJson(res, 200, { ok: true, registry: registryInfo() });
    }
    if (url.pathname === '/__admin/api/install') {
      const version = String(body.version ?? '').trim();
      if (!validVersionSpec(version)) return sendJson(res, 400, { error: `"${version}" is not a dist-tag or a version` });
      if (job.running) return sendJson(res, 409, { error: 'an install is already running' });
      // It reports its progress through the event stream.
      runInstall(version).catch((error) => log.error(`install of ${version} could not run: ${error.message}`));
      return sendJson(res, 202, { ok: true, version });
    }
    if (url.pathname === '/__admin/api/restart') {
      // "idle" leaves the moment to dsh-reload; without a body this restarts right away.
      if (body.when === 'idle') {
        const result = requestRestart({ when: 'idle', reason: 'from the console' });
        return sendJson(res, result.ok ? 200 : result.status, result);
      }
      return sendJson(res, 200, await restart());
    }
    if (url.pathname === '/__admin/api/restart/cancel') {
      return sendJson(res, 200, cancelRestart());
    }
    if (url.pathname === '/__admin/api/plugins/update') {
      const result = await updateCheckout({ ref: body.ref, force: body.force, restart: body.restart });
      return sendJson(res, result.ok ? 200 : result.status, result);
    }
    return sendJson(res, 404, { error: 'unknown endpoint' });
  }

  /**
   * The control socket's API, for dsh-reload and the dshxd command inside the container. The
   * socket is only reachable from inside the container, so it takes no login.
   */
  async function control(req, res) {
    const url = new URL(req.url, 'http://dshxd.invalid');
    const endpoint = `${req.method} ${url.pathname}`;
    const answer = (result) => sendJson(res, result.ok === false ? result.status ?? 400 : 200, result);
    try {
      if (endpoint === 'GET /v1/state') return answer({ ok: true, ...snapshot() });
      if (endpoint === 'GET /v1/watch') return watch(res);
      if (req.method !== 'POST') return sendJson(res, 404, { ok: false, error: 'unknown endpoint' });
      const body = await readJson(req);
      if (url.pathname === '/v1/restart') return answer(requestRestart(body));
      if (url.pathname === '/v1/restart/cancel') return answer(cancelRestart());
      if (url.pathname === '/v1/plugins/update') return answer(await updateCheckout(body));
      return sendJson(res, 404, { ok: false, error: 'unknown endpoint' });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  function serveWaiting(res) {
    const body = WAITING_PAGE;
    res.writeHead(503, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'Retry-After': '2',
    });
    res.end(body);
  }

  let page = null;
  function servePage(res) {
    page ??= readFileSync(PAGE, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(page),
      'Cache-Control': 'no-store',
    });
    res.end(page);
  }

  /** Answers what belongs to the console itself. Returns false for requests the proxy should carry to dsh. */
  async function route(req, res) {
    const pathname = pathnameOf(req.url || '/');

    // The console is what must be up; dsh being down is what the page is for.
    if (pathname === '/__health') {
      serveHealth(res, { dsh: status }, true);
      return true;
    }
    if (pathname === '/__admin' || pathname === '/__admin/') {
      servePage(res);
      return true;
    }
    if (pathname.startsWith('/__admin/api/')) {
      await api(req, res);
      return true;
    }

    if (status === 'ready') return false;
    // A restart is on its way: the page waits for dsh and then loads.
    if (isDocumentRequest(req) && (restarting || status === 'starting')) {
      serveWaiting(res);
      return true;
    }
    // Without dsh there is nothing to show at / but the way to fix that.
    if (isDocumentRequest(req)) {
      res.writeHead(302, { Location: '/__admin/', 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    sendJson(res, 503, { error: `dsh is ${status}` });
    return true;
  }

  async function shutdown() {
    closing = true;
    installing?.abort();
    for (const res of streams) res.end();
    for (const res of watchers) res.end();
    if (booting) await booting;
    await stop();
  }

  return { route, control, boot, shutdown, snapshot, requestRestart, cancelRestart, updateCheckout };
}
