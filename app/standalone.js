// Standalone mode, the default for every variant except admin: one process that runs dsh, the
// reverse proxy in front of it, and nothing else. If dsh dies, so does this process, which takes
// the container down and lets its restart policy bring it back.
import { loadConfig } from './lib/config.js';
import { createLogger } from './lib/log.js';
import { createLaunchToken } from './lib/launch-token.js';
import { createUpstream } from './lib/upstream.js';
import { createProxyServer } from './lib/proxy.js';
import { installedVersion, startDsh } from './lib/dsh.js';
import { pathnameOf, serveHealth } from './lib/http.js';

const log = createLogger('dshxd');
const config = loadConfig();

if (!config.authEnabled) {
  log.warn('PROXY_USERNAME and PROXY_PASSWORD are not both set: anyone who can reach this port gets a dsh session');
}

// dsh's death takes this process down with it, so a proxy that answers means a dsh that listens.
function healthRoute(req, res) {
  if (pathnameOf(req.url || '/') !== '/__health') return false;
  serveHealth(res, { mode: 'standalone', dsh: 'ready' }, true);
  return true;
}

const token = createLaunchToken(config.token);
const upstream = createUpstream({ port: config.dshPort, log });
const dsh = startDsh({
  port: config.dshPort,
  args: config.dshArgs,
  cwd: config.workdir,
  token,
  log,
  output: createLogger('dsh'),
});

let stopping = false;
dsh.exited.then(({ code, signal }) => {
  if (stopping) return;
  log.error(`dsh exited (code ${code}, signal ${signal ?? 'none'})`);
  process.exit(code > 0 ? code : 1);
});

if (!(await dsh.ready(config.startupTimeoutMs))) {
  log.error(`dsh did not start listening within ${config.startupTimeoutMs / 1000} seconds`);
  await dsh.stop();
  process.exit(1);
}
log.info(`dsh ${installedVersion(config.installDir) ?? 'unknown version'} is listening on ${upstream.origin}`);

const { server } = createProxyServer({ config, upstream, token, route: healthRoute });
server.listen(config.proxyPort, '0.0.0.0', () => {
  const auth = config.authEnabled ? 'Basic Auth on' : 'no authentication';
  log.info(`proxying 0.0.0.0:${config.proxyPort} to ${upstream.origin} (${auth})`);
});

async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  await dsh.stop();
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, shutdown);
}
