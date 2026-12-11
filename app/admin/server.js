// The dshxd server. The console at /__admin/ manages the dsh installation and the process
// behind it, and the proxy serves dsh to the LAN whenever it runs.
import { loadConfig } from '../lib/config.js';
import { createLogger } from '../lib/log.js';
import { createLaunchToken } from '../lib/launch-token.js';
import { createUpstream } from '../lib/upstream.js';
import { createProxyServer } from '../lib/proxy.js';
import { createConsole } from './console.js';
import { listenControl } from '../lib/control.js';

const log = createLogger('dshxd');
const config = loadConfig();

if (!config.authEnabled) {
  log.warn('PROXY_USERNAME and PROXY_PASSWORD are not both set: anyone who can reach this port can install software and get a dsh session');
}

const token = createLaunchToken(config.token);
const upstream = createUpstream({ port: config.dshPort, log });
const admin = createConsole({ config, upstream, token, log });
const { server } = createProxyServer({ config, upstream, token, route: admin.route, browserSocket: config.browserSocket });

// The control socket comes up before dsh, which reads its path from DSHXD_SOCKET. A socket that
// cannot be opened costs restart requests from inside dsh, not the console.
let closeControl = null;
if (config.controlSocket) {
  try {
    closeControl = await listenControl({ socketPath: config.controlSocket, handler: admin.control, log });
  } catch (error) {
    log.error(`the control socket ${config.controlSocket} could not be opened: ${error.message}`);
  }
}

server.listen(config.proxyPort, '0.0.0.0', () => {
  const auth = config.authEnabled ? 'Basic Auth on' : 'no authentication';
  log.info(`admin console and proxy listening on 0.0.0.0:${config.proxyPort} (${auth}); the console is at /__admin/`);
  admin
    .boot()
    .then((result) => {
      if (!result.ok) log.warn(`dsh is not running: ${result.reason}. Open /__admin/ to install or start it.`);
    })
    .catch((error) => log.error(`dsh could not be started: ${error.message}`));
});

async function shutdown() {
  await admin.shutdown();
  await closeControl?.();
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, shutdown);
}
