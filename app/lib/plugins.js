// The plugins the image ships with come from github.com/eru123/dsh-plugins, checked out at build
// time. This links them into a profile with dsh's own plugin command, so the profile ends up the
// way the Plugins page leaves it, and runs the scripts that edit dsh's client bundles for the
// plugins that need those edits.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { runCommand } from './npm.js';

// Directories under the checkout's plugins/, in bundle order: where two of them patch the same
// row, the later one wins. A checkout that carries dshxd.json names its own list instead (see
// pluginList), so a plugin added to the repository needs no change here. This list is for an
// older checkout without that file.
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
// The checkout's own description of what dshxd installs from it.
const LIST_FILE = 'dshxd.json';

/** The commit of eru123/dsh-plugins the image was built from, or null outside an image build. */
export function pluginsCommit(file = COMMIT_FILE) {
  try {
    return readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * The commit a git checkout of the plugins is at, read from its files so that no git process is
 * needed. Null when the directory is not a git checkout, or HEAD names a ref that cannot be read.
 */
export function checkoutCommit(pluginsDir) {
  const git = path.join(pluginsDir, '.git');
  let head;
  try {
    head = readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  if (SHA.test(head)) return head;
  const ref = head.startsWith('ref: ') ? head.slice(5) : null;
  if (ref === null) return null;
  try {
    const value = readFileSync(path.join(git, ref), 'utf8').trim();
    if (SHA.test(value)) return value;
  } catch {
    // Not a loose ref: it may be packed.
  }
  try {
    for (const line of readFileSync(path.join(git, 'packed-refs'), 'utf8').split('\n')) {
      const [sha, name] = line.split(' ');
      if (name === ref && SHA.test(sha)) return sha;
    }
  } catch {
    // No packed refs either.
  }
  return null;
}

/** True when the plugins directory is a git checkout dshxd can update. */
export const isCheckout = (pluginsDir) => existsSync(path.join(pluginsDir, '.git'));

const stringList = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item !== '');

/**
 * The plugins to install and the patch scripts to run, as the checkout lists them in dshxd.json:
 * { "plugins": [...directories under plugins/...], "corePatches": [...paths from the root...] }.
 * Falls back to the lists in this file when the checkout has no such file. A file that is there
 * but malformed is an error, so a typo cannot quietly drop every plugin.
 */
export function pluginList(pluginsDir) {
  const file = path.join(pluginsDir, LIST_FILE);
  if (!existsSync(file)) return { plugins: BUILTIN_PLUGINS, corePatches: CORE_PATCHES, source: 'dshxd' };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${LIST_FILE} in the plugins checkout is not valid JSON: ${error.message}`);
  }
  if (!stringList(parsed?.plugins) || !stringList(parsed?.corePatches)) {
    throw new Error(`${LIST_FILE} in the plugins checkout needs "plugins" and "corePatches", each a list of names`);
  }
  // Each name stays inside the checkout.
  for (const name of [...parsed.plugins, ...parsed.corePatches]) {
    if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error(`${LIST_FILE} names a path outside the checkout: ${name}`);
  }
  return { plugins: parsed.plugins, corePatches: parsed.corePatches, source: LIST_FILE };
}

/**
 * Puts back every file of dsh's package that a patch script changed, from the copy the script
 * kept with .orig appended, and removes that copy. The scripts then patch pristine files and keep
 * a fresh copy. Run before the patches whenever the plugins checkout moved to another commit: an
 * edited script may no longer recognize what its older version wrote.
 *
 * Looks only where the scripts write: dsh's own package and its @deepseek-ai packages, never into
 * their dependencies. Resolves to the number of files restored.
 */
export function restoreOriginals(installDir) {
  const root = path.join(installDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  let restored = 0;
  const walk = (directory, depth) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') {
          // Only dsh's own node_modules, and only its @deepseek-ai scope.
          if (directory === root) walk(path.join(full, '@deepseek-ai'), 0);
          continue;
        }
        if (depth < 8) walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.orig')) {
        copyFileSync(full, full.slice(0, -'.orig'.length));
        unlinkSync(full);
        restored += 1;
      }
    }
  };
  walk(root, 0);
  return restored;
}

/**
 * Runs git in the checkout and resolves to its output once git has exited and its output has
 * been read to the end. (runCommand resolves on exit, which suits npm, whose helpers can hold its
 * pipes open; output read after that would race with the caller.) Rejects with git's own error
 * output. Each output line also goes to `onLine`.
 */
function git(pluginsDir, args, { env, onLine = () => {}, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', pluginsDir, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: timeoutMs, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      for (const line of `${stdout}\n${stderr}`.split('\n')) if (line.trim() !== '') onLine(line);
      if (error) {
        const how = error.killed ? 'was stopped after taking too long' : `exited with status ${error.code}`;
        return reject(new Error([`git ${args[0]} ${how}`, ...stderr.trim().split('\n').slice(-8)].join('\n')));
      }
      resolve(stdout);
    });
  });
}

/**
 * Moves the plugins checkout to the newest commit of `ref` (a branch, tag or commit) on its
 * origin. Refuses when the checkout has changes of its own, unless `force` is set, since a forced
 * update throws them away. Resolves to the commit before and after.
 */
export async function updatePlugins({ pluginsDir, ref, force = false, env = process.env, log }) {
  if (!isCheckout(pluginsDir)) throw new Error(`${pluginsDir} is not a git checkout, so it cannot be updated`);
  if (typeof ref !== 'string' || !/^[\w./-]+$/.test(ref) || ref.startsWith('-')) throw new Error(`"${ref}" is not a branch, tag or commit`);
  const lines = [];
  const onLine = (line) => {
    lines.push(line);
    log?.info(`[plugins] ${line}`);
  };
  const from = checkoutCommit(pluginsDir);
  if (!force) {
    const changes = (await git(pluginsDir, ['status', '--porcelain', '--untracked-files=no'], { env })).split('\n').filter((line) => line.trim() !== '');
    if (changes.length > 0) {
      throw new Error(`the plugins checkout has ${changes.length} changed file(s), so it was not updated. Commit or drop them, or update with force to throw them away`);
    }
  }
  await git(pluginsDir, ['fetch', '--depth', '1', 'origin', ref], { env, onLine });
  await git(pluginsDir, ['checkout', '--detach', ...(force ? ['--force'] : []), 'FETCH_HEAD'], { env, onLine });
  return { from, to: checkoutCommit(pluginsDir), output: lines };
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
  plugins,
}) {
  const source = path.join(pluginsDir, 'plugins');
  if (!existsSync(source)) return { added: [], failed: [], held: [] };
  plugins ??= pluginList(pluginsDir).plugins;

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
export async function applyCorePatches({ pluginsDir, env, log, patches }) {
  if (!existsSync(pluginsDir)) return false;
  patches ??= pluginList(pluginsDir).corePatches;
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

/** The title a plugin gives itself in locale/en.json, or null. */
function pluginTitle(directory) {
  try {
    const title = JSON.parse(readFileSync(path.join(directory, 'locale', 'en.json'), 'utf8'))?.meta?.title;
    return typeof title === 'string' && title.trim() !== '' ? title.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Each plugin the checkout lists, as the console page shows it: its directory, its package name,
 * its title, and whether the profile holds it and has it switched on. Never throws: a checkout
 * that cannot be read gives an empty list.
 */
export function describePlugins({ pluginsDir, home, profile = 'web' }) {
  let list;
  try {
    list = pluginList(pluginsDir).plugins;
  } catch {
    return [];
  }
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(path.join(home, 'profiles', profile, 'package.json'), 'utf8'));
  } catch {
    // No profile yet.
  }
  const dependencies = manifest.dependencies ?? {};
  const bundles = new Set(manifest.dsh?.profile?.bundles ?? []);
  return list.map((directory) => {
    const location = path.join(pluginsDir, 'plugins', directory);
    let name = null;
    try {
      name = JSON.parse(readFileSync(path.join(location, 'package.json'), 'utf8')).name ?? null;
    } catch {
      // Listed but missing; shown as such.
    }
    const held = name !== null && Object.hasOwn(dependencies, name);
    return { directory, name, title: pluginTitle(location), held, enabled: held && bundles.has(name) };
  });
}

/**
 * The commit `ref` points at on the checkout's origin, without fetching anything. Null when it
 * cannot be asked (no checkout, no network, no such ref).
 */
export async function remoteCommit({ pluginsDir, ref, env = process.env, timeoutMs = 15_000 }) {
  if (!isCheckout(pluginsDir) || typeof ref !== 'string' || !/^[\w./-]+$/.test(ref) || ref.startsWith('-')) return null;
  if (SHA.test(ref)) return ref;
  let lines;
  try {
    lines = (await git(pluginsDir, ['ls-remote', 'origin', `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`], { env, timeoutMs })).split('\n');
  } catch {
    return null;
  }
  // Prefer a branch, then a tag (a peeled tag names its commit), then whatever matched.
  const rows = lines.map((line) => line.split('\t')).filter(([sha]) => SHA.test(sha));
  const pick = (want) => rows.find(([, name]) => name === want)?.[0];
  return pick(`refs/heads/${ref}`) ?? pick(`refs/tags/${ref}^{}`) ?? pick(`refs/tags/${ref}`) ?? rows[0]?.[0] ?? null;
}
