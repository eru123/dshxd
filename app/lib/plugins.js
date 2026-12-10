// The plugins the image ships with come from github.com/eru123/dsh-plugins, checked out at build
// time. This links them into a profile with dsh's own plugin command, so the profile ends up the
// way the Plugins page leaves it, and runs the scripts that edit dsh's client bundles for the
// plugins that need those edits.
import { existsSync, lstatSync, readFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { runCommand } from './npm.js';

// Directories under the checkout's plugins/, in bundle order: where two of them patch the same
// row, the later one wins.
export const BUILTIN_PLUGINS = [
  'dsh-no-official',
  'dsh-usage',
  'dsh-dispatcher',
  'dsh-skill-mention',
  'dsh-session-mention',
  'dsh-sidebar-tweaks',
  'dsh-brand',
  'dsh-writing-style',
  'dsh-mcp-searxng',
  'dsh-session-archive',
  'dsh-paths',
  'dsh-github-connector',
];

// Edits to dsh's own client bundles, in the order the plugins README gives. Each keeps a copy of
// the file with .orig appended, is safe to repeat, and fails when this dsh version's bundles no
// longer hold the text it edits.
export const CORE_PATCHES = [
  'core-patches/input-triggers.mjs',
  'plugins/dsh-dispatcher/patch-sidebar-fixed-row.mjs',
  'plugins/dsh-dispatcher/patch-sidebar-hidden-sessions.mjs',
  'core-patches/brand-wording.mjs',
  'core-patches/chat-loader-phrase.mjs',
  'plugins/dsh-brand/patch-frontend.mjs',
];

// Written by the build with the commit the checkout holds.
const COMMIT_FILE = '/app/plugins-commit';

/** The commit of eru123/dsh-plugins the image was built from, or null outside an image build. */
export function pluginsCommit(file = COMMIT_FILE) {
  try {
    return readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Gives a plugin directory its `node_modules` link to dsh's. Plugin code imports @deepseek-ai/*
 * the way the Host does, and Node finds those packages through that link.
 */
function linkModules(pluginDirectory, modules) {
  const link = path.join(pluginDirectory, 'node_modules');
  try {
    lstatSync(link);
    return;
  } catch {
    // Nothing there yet.
  }
  symlinkSync(modules, link, 'dir');
}

/** The name a plugin's manifest declares. Throws when the checkout lacks the plugin. */
function pluginName(source, directory) {
  const manifest = path.join(source, directory, 'package.json');
  if (!existsSync(manifest)) throw new Error(`the plugins checkout has no plugin called ${directory}`);
  return JSON.parse(readFileSync(manifest, 'utf8')).name;
}

/**
 * Makes sure the profile holds every plugin the image ships with, adding the ones it lacks with
 * dsh's own plugin command. A plugin the profile already holds is left alone, switched off or
 * not: the Plugins page decides about those.
 *
 * Resolves to the plugin names added now, the ones that failed to be added with the reason, and
 * every built-in the profile holds afterwards. Does nothing when there is no checkout.
 */
export async function installBuiltinPlugins({
  home,
  installDir,
  pluginsDir,
  dsh,
  env,
  log,
  profile = 'web',
  plugins = BUILTIN_PLUGINS,
}) {
  const source = path.join(pluginsDir, 'plugins');
  if (!existsSync(source)) return { added: [], failed: [], held: [] };

  const modules = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
  const manifest = path.join(home, 'profiles', profile, 'package.json');
  const dependencies = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')).dependencies ?? {}) : {};
  const result = { added: [], failed: [], held: [] };

  for (const directory of plugins) {
    const name = pluginName(source, directory);
    const location = path.join(source, directory);
    linkModules(location, modules);
    if (Object.hasOwn(dependencies, name)) {
      result.held.push(name);
      continue;
    }
    try {
      await runCommand(dsh, ['plugin', '--profile', profile, 'add', `link:${location}`], {
        env: { ...env, DSH_HOME: home },
        onLine: (line) => log.info(`[${name}] ${line}`),
      });
      result.added.push(name);
      result.held.push(name);
    } catch (error) {
      result.failed.push({ name, reason: error.message });
    }
  }
  return result;
}

/**
 * Runs the plugins' edits to dsh's client bundles. Safe to repeat after every install.
 *
 * Rejects when one of them fails, which means this dsh version's bundles no longer hold the text
 * it edits. Resolves to false when there is no checkout to run them from.
 */
export async function applyCorePatches({ pluginsDir, env, log, patches = CORE_PATCHES }) {
  if (!existsSync(pluginsDir)) return false;
  for (const script of patches) {
    const lines = [];
    try {
      await runCommand(process.execPath, [path.join(pluginsDir, script)], { env, onLine: (line) => lines.push(line) });
    } catch (error) {
      // The message names the script and carries what it said.
      throw new Error(`a core patch failed: ${error.message}`, { cause: error });
    }
    // Each script ends with a line that says what it found: written, or already in place.
    log.info(`${script}: ${lines.at(-1) ?? 'ran without output'}`);
  }
  return true;
}
