// What the image does to dsh and to a fresh Harness home. The build runs it once, after dsh and
// the plugins are in place. The console repeats it for every dsh it starts.
import { homedir } from 'node:os';
import path from 'node:path';
import { customizeDsh } from './lib/customize.js';
import { createLogger } from './lib/log.js';

const installDir = process.env.DSH_INSTALL_DIR || '/opt/dsh';
const pluginsDir = process.env.DSH_PLUGINS_DIR || '/opt/dsh-plugins';
const home = process.env.DSH_HOME || path.join(homedir(), '.dsh');
const log = createLogger('dshxd');

// An image that ships with any of this left undone is not the image this build is for.
const { problems, plugins } = await customizeDsh({
  installDir,
  pluginsDir,
  home,
  dsh: path.join(installDir, 'bin', 'dsh'),
  env: process.env,
  log,
});
for (const problem of problems) log.error(problem);
if (problems.length > 0) process.exit(1);
log.info(`the profile holds ${plugins.held} built-in plugins from dsh-plugins ${plugins.commit}`);
