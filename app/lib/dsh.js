import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// How long dsh gets to shut down cleanly before it is killed.
const STOP_GRACE_MS = 10_000;
const READY_POLL_MS = 500;
// How long to wait for dsh's launch line once its port answers.
const TOKEN_GRACE_MS = 5_000;

// Switches every telemetry row off, whatever the profile says. The packages behind most of them
// are not in the image (telemetry.js), so dsh must never get as far as mounting them.
export const NO_TELEMETRY_PATCH = fileURLToPath(new URL('./no-telemetry.yml', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The version of the dsh package installed under `installDir`, or null when there is none. */
export function installedVersion(installDir) {
  try {
    const manifest = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    return JSON.parse(readFileSync(manifest, 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** The environment dsh runs in. */
function dshEnvironment(env) {
  // The agent's shell tool inherits this environment, so it gets neither the proxy's password
  // nor its launch token.
  const { PROXY_USERNAME, PROXY_PASSWORD, DSH_TOKEN, ...rest } = env;
  // dsh's own switch for its session telemetry. The patch file already switches that row off;
  // this is the second, independent switch, so it is set whatever the container was started with.
  return { ...rest, DSH_TELEMETRY_DISABLED: '1' };
}
/** True as soon as the port answers with anything at all, the 401 of an anonymous request included. */
function isListening(port) {
  return fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }).then(
    () => true,
    () => false,
  );
}

/**
 * Starts `dsh web` on the loopback interface and reports when it is listening.
 *
 * `token` is a launch token object (see launch-token.js) that receives the token dsh prints.
 */
export function startDsh({ port, bin = 'dsh', args = [], cwd, token, log, output, env = process.env }) {
  mkdirSync(cwd, { recursive: true });
  // dsh takes its own options, --patch among them, right after the profile name; what follows the
  // first app argument belongs to the app. So no extra argument can name a later overlay.
  const command = [bin, 'web', '--patch', NO_TELEMETRY_PATCH, '--port', String(port), '--no-open', ...args];
  log.info(`starting: ${command.join(' ')} (workspace ${cwd})`);

  const child = spawn(command[0], command.slice(1), {
    cwd,
    env: dshEnvironment(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let gone = false;
  const exited = new Promise((resolve) => {
    // A process that never started emits "error" and may skip "exit" altogether.
    child.once('error', (error) => {
      gone = true;
      log.error(`cannot start ${bin}: ${error.message}`);
      resolve({ code: -1, signal: null });
    });
    child.once('exit', (code, signal) => {
      gone = true;
      resolve({ code, signal });
    });
  });

  for (const stream of [child.stdout, child.stderr]) {
    // Line by line, so a token split across two chunks is still seen whole.
    readline.createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
      if (line.trim() === '') return;
      token?.readFromLine(line);
      output.info(line);
    });
  }

  async function ready(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const outcome = await Promise.race([
        isListening(port).then((listening) => (listening ? 'listening' : 'waiting')),
        exited.then(() => 'exited'),
      ]);
      if (outcome === 'listening') return await hasLaunchToken();
      if (outcome === 'exited') return false;
      await sleep(READY_POLL_MS);
    }
    return false;
  }

  /**
   * dsh prints its launch line shortly after its port starts answering. The proxy must not take
   * requests before that, or a first visit would be refused instead of signed in.
   */
  async function hasLaunchToken() {
    if (!token || token.fixed) return true;
    const deadline = Date.now() + TOKEN_GRACE_MS;
    while (!token.get() && Date.now() < deadline) await sleep(READY_POLL_MS);
    if (!token.get()) {
      log.warn('dsh is listening but printed no launch token; first visits will be refused until it does');
    }
    return true;
  }

  function stop() {
    return new Promise((resolve) => {
      if (gone) return resolve();
      const force = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  return { child, exited, ready, stop };
}
