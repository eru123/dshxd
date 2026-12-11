/**
 * Settings read once from the environment. Every value has a default that matches a plain
 * `docker run` of the image.
 */
import { homedir } from 'node:os';
import path from 'node:path';

const DEFAULT_ALLOW_SCRIPTS = '@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs';

function port(name, env, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be a port number between 1 and 65535, got "${raw}"`);
  }
  return value;
}

function seconds(name, env, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a whole number of seconds greater than 0, got "${raw}"`);
  }
  return value;
}

/** Splits a command line into arguments, honoring single and double quotes. */
export function splitArgs(text) {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter((argument) => argument.length > 0);
}

export function loadConfig(env = process.env) {
  const config = {
    // dsh listens here, on the container's loopback interface only.
    dshPort: port('DSH_PORT', env, 3079),
    // The proxy listens here on every interface; it is the port worth publishing.
    proxyPort: port('PROXY_PORT', env, 3080),
    // How long dsh gets to start listening before the start is given up.
    startupTimeoutMs: seconds('DSH_STARTUP_TIMEOUT', env, 120) * 1000,
    // Basic Auth is on only when both values are set.
    username: env.PROXY_USERNAME || '',
    password: env.PROXY_PASSWORD || '',
    // Where the image (or the admin console) installed dsh.
    installDir: env.DSH_INSTALL_DIR || '/opt/dsh',
    // dsh uses the directory it is started in as the agent's workspace root.
    workdir: env.DSH_WORKDIR || '/workspace',
    // Where dsh keeps profiles and sessions. The built-in plugins are linked into its web profile.
    home: env.DSH_HOME?.trim() || path.join(homedir(), '.dsh'),
    // The plugins the image ships with, checked out at build time.
    pluginsDir: env.DSH_PLUGINS_DIR || '/opt/dsh-plugins',
    // The branch, tag or commit "Update plugins" follows until the console saves another.
    pluginsRef: env.DSH_PLUGINS_REF?.trim() || 'main',
    // Where the console takes restart and update requests from inside the container. Empty
    // switches the socket off.
    controlSocket: env.DSHXD_SOCKET === undefined ? '/run/dshxd/control.sock' : env.DSHXD_SOCKET.trim(),
    // Where the dsh-browser plugin listens for the SKIDDPH Browser extension. The proxy forwards
    // /__browser/ there ahead of Basic Auth; the plugin checks its own paired tokens. Empty
    // switches the route off.
    browserSocket: env.DSH_BROWSER_SOCKET === undefined ? '/run/dshxd/browser.sock' : env.DSH_BROWSER_SOCKET.trim(),
    // Extra arguments appended to `dsh web`.
    dshArgs: splitArgs(env.DSH_ARGS || ''),
    // A launch token given by hand, instead of the one read from dsh's output.
    token: env.DSH_TOKEN || '',
    registry: env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/',
    allowScripts: env.NPM_ALLOW_SCRIPTS || DEFAULT_ALLOW_SCRIPTS,
  };

  if (config.dshPort === config.proxyPort) {
    throw new Error(`DSH_PORT and PROXY_PORT must differ (both are ${config.dshPort})`);
  }
  config.authEnabled = Boolean(config.username && config.password);
  return config;
}
