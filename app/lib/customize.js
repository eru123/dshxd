// What this image does to a dsh installation and its profile, beyond installing dsh: telemetry
// out, the plugins' edits to dsh's client bundles in, and the plugins linked into the profile.
// The build runs it once; the console repeats it whenever it starts dsh, so a version installed
// from the console ends up the same way.
import { installBuiltinPlugins, pluginsCommit, applyCorePatches, restoreOriginals } from './plugins.js';
import { removeTelemetry } from './telemetry.js';

/**
 * Applies all three steps to the installation under `installDir` and the profile in `home`.
 *
 * A step that fails is reported in `problems` and does not stop the others: dsh can still start,
 * and the console shows what was left undone. Resolves to those problems and to the plugins the
 * profile holds afterwards.
 */
export async function customizeDsh({
  installDir,
  pluginsDir,
  home,
  dsh,
  env,
  log,
  commit = pluginsCommit(),
  plugins,
  // Put back what earlier patches changed before patching again. The console sets it when the
  // plugins checkout moved to another commit since the last start.
  restore = false,
}) {
  const result = { problems: [], plugins: { commit, held: 0 } };

  try {
    const { removed, bytes } = await removeTelemetry(installDir);
    if (removed.length > 0) log.info(`removed ${removed.length} telemetry packages from dsh (${(bytes / 1048576).toFixed(1)} MB)`);
  } catch (error) {
    result.problems.push(error.message);
    log.error(error.message);
  }

  try {
    if (restore) {
      const restored = restoreOriginals(installDir);
      if (restored > 0) log.info(`put back ${restored} patched files of dsh before patching them again`);
    }
    if (await applyCorePatches({ pluginsDir, env, log })) log.info('branding patches applied to dsh');
  } catch (error) {
    result.problems.push(error.message);
    log.error(error.message);
  }

  try {
    const { added, failed, held } = await installBuiltinPlugins({ home, installDir, pluginsDir, dsh, env, log, plugins });
    result.plugins.held = held.length;
    for (const { name, reason } of failed) {
      const problem = `the built-in plugin ${name} was not added to the profile: ${reason}`;
      result.problems.push(problem);
      log.error(problem);
    }
  } catch (error) {
    result.problems.push(error.message);
    log.error(error.message);
  }

  return result;
}
