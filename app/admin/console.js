// The admin console: decides which dsh version is installed, runs it, and sits in front of it
// with the proxy. It keeps running when dsh is not installed or has stopped, so the page at
// /__admin/ can always fix that.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { customizeDsh } from '../lib/customize.js';
import { createLogger } from '../lib/log.js';
import { installedVersion, startDsh } from '../lib/dsh.js';
import { DEFAULT_REGISTRY, fetchVersions, installDsh, validRegistry, validVersionSpec } from '../lib/npm.js';
import { pluginsCommit } from '../lib/plugins.js';
import { pathnameOf, readJson, sendJson, serveHealth } from '../lib/http.js';
import { isDocumentRequest } from '../lib/upstream.js';

const PAGE = new URL('./index.html', import.meta.url);
// How long the list of available versions is reused before the registry is asked again.
const VERSIONS_CACHE_MS = 5 * 60_000;
// How often an idle event stream says something, so a proxy in front does not close it.
const PING_MS = 20_000;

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
  const dshEnvironment = { ...env, PATH: `${path.dirname(dshBin)}:${env.PATH || ''}` };

  // What the image does to dsh before it starts, as of the last start: the plugins the profile
  // holds, and anything that could not be done. Null until dsh was started once.
  const customization = { plugins: null, problems: [] };

  /** The image's own changes to dsh and its profile. A step that fails is shown, not fatal. */
  async function prepare() {
    try {
      const { problems, plugins } = await customizeDsh({
        installDir: config.installDir,
        pluginsDir: config.pluginsDir,
        home: config.home,
        dsh: dshBin,
        env: dshEnvironment,
        log,
        commit,
      });
      customization.plugins = plugins.held;
      customization.problems = problems;
    } catch (error) {
      customization.problems = [error.message];
      log.error(`dsh was not prepared: ${error.message}`);
    }
  }

  // Forgets `started` if it is still the current process. Returns whether it was.
  function release(started) {
    if (dsh !== started) return false;
    dsh = null;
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
      if (release(started)) log.warn(`dsh exited (code ${code}, signal ${signal ?? 'none'}); /__admin/ can start it again`);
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
    status = installedVersion(config.installDir) === null ? 'not installed' : 'stopped';
    token.reset();
    upstream.reset();
    await current?.stop();
  }

  async function restart() {
    if (booting) await booting;
    await stop();
    return boot();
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
      broadcast('done', { ok: true, version: installed });
    } catch (error) {
      job.ok = false;
      emit(`error: ${error.message}`);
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
      customization: { commit, ...customization },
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
    if (endpoint === 'GET /__admin/api/versions') {
      const refresh = url.searchParams.get('refresh') === '1';
      return sendJson(res, 200, await versions(refresh));
    }

    // Everything below changes the installation, so it is POST with same-origin JSON only.
    if (req.method !== 'POST') {
      const changesSomething = ['/__admin/api/registry', '/__admin/api/install', '/__admin/api/restart'].includes(url.pathname);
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
      return sendJson(res, 200, await restart());
    }
    return sendJson(res, 404, { error: 'unknown endpoint' });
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
    if (booting) await booting;
    await stop();
  }

  return { route, boot, shutdown, snapshot };
}
