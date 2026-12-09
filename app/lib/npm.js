import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { installedVersion } from './dsh.js';

// A dist-tag such as "latest", or an exact version such as "0.2.2-rc.5". Nothing else may reach
// npm as a version: an option, a URL, or a path would steer the install somewhere else.
const VERSION_SPEC = /^(?:[a-z][a-z0-9._-]{0,63}|\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)$/i;

/** The default registry, used when neither the environment nor the admin page names one. */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

export function validVersionSpec(value) {
  return typeof value === 'string' && VERSION_SPEC.test(value);
}

/** An http(s) registry URL without credentials in it. */
export function validRegistry(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/**
 * Runs a command and hands each non-empty line of its output to `onLine`. Resolves when the
 * command exits with status 0 and rejects with a message naming the status otherwise.
 */
export function runCommand(command, args, { env = process.env, onLine = () => {}, signal = undefined, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], signal });

    // Line by line, so the admin page gets readable output however npm buffers it.
    const lines = (stream) => {
      readline.createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
        if (line.trim() !== '') onLine(line);
      });
    };
    lines(child.stdout);
    // Kept apart: the tail of a command's error output is the most useful thing to show when it fails.
    const complaints = [];
    readline.createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => {
      if (line.trim() === '') return;
      onLine(line);
      complaints.push(line);
      if (complaints.length > 8) complaints.shift();
    });

    if (timeoutMs > 0) {
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.once('exit', () => clearTimeout(timer));
    }

    // "exit" rather than "close": the helpers npm starts (node-gyp, make) inherit its pipes and
    // can hold them open long after npm itself is done.
    child.once('error', (error) => reject(new Error(`cannot run ${command}: ${error.message}`)));
    child.once('exit', (code, killedBy) => {
      if (code === 0) return resolve();
      const how = killedBy ? `was killed by ${killedBy}` : `exited with status ${code}`;
      reject(new Error([`${command} ${args[0]} ${how}`, ...complaints].join('\n')));
    });
  });
}

/** The JSON `npm view` prints for one field, however it is wrapped. */
function parseView(lines) {
  const text = lines.join('\n');
  const start = text.search(/[[{]/);
  if (start === -1) throw new Error('npm printed nothing');
  return JSON.parse(text.slice(start));
}

/**
 * Asks the registry which dsh versions exist. Never throws: a registry that cannot be reached
 * is reported in `error`, so the page can say so instead of failing.
 */
export async function fetchVersions({ registry, env = process.env, npm = 'npm', timeoutMs = 60_000 }) {
  const result = { distTags: null, list: [], error: null };
  const view = async (field) => {
    const lines = [];
    await runCommand(npm, ['view', '@deepseek-ai/dsh', field, '--json'], {
      env: { ...env, npm_config_registry: registry },
      timeoutMs,
      onLine: (line) => lines.push(line),
    });
    return parseView(lines);
  };

  try {
    const tags = await view('dist-tags');
    if (tags && typeof tags === 'object' && !Array.isArray(tags)) result.distTags = tags;
  } catch (error) {
    result.error = error.message;
  }
  try {
    const versions = await view('versions');
    if (Array.isArray(versions)) result.list = versions;
  } catch (error) {
    result.error ??= error.message;
  }
  if (result.error === null && result.distTags === null && result.list.length === 0) {
    result.error = 'the registry returned no version information';
  }
  return result;
}

/**
 * Installs a dsh version into `installDir` with npm, streaming npm's output to `onLine`.
 * Returns the version that ended up installed, which for a dist-tag is whatever it resolves to.
 */
export async function installDsh({ installDir, version, registry, allowScripts, env = process.env, npm = 'npm', signal = undefined, onLine = () => {} }) {
  if (!validVersionSpec(version)) throw new Error(`"${version}" is not a dist-tag or a version`);
  await runCommand(
    npm,
    [
      'install',
      '-g',
      '--prefix',
      installDir,
      '--no-audit',
      '--no-fund',
      `--allow-scripts=${allowScripts}`,
      '--strict-allow-scripts',
      `@deepseek-ai/dsh@${version}`,
    ],
    { env: { ...env, npm_config_registry: registry }, onLine, signal },
  );

  const installed = installedVersion(installDir);
  if (installed === null) throw new Error('npm finished, but no dsh package is installed');
  return installed;
}
