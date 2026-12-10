// dsh ships telemetry on OpenTelemetry: packages that only the telemetry rows mount, the modules
// they are built on, and one more package only they use. no-telemetry.yml switches those rows off
// wherever the console starts dsh; this takes the packages out of an installation, after checking
// that nothing else in the version at hand loads them.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// What the telemetry rows of a profile mount, and the one package only the last of them uses.
const PACKAGES = [
  '@deepseek-ai/dsh-otel',
  '@deepseek-ai/dsh-host-product-telemetry-otel',
  '@deepseek-ai/dsh-session-telemetry-otel',
  '@deepseek-ai/dsh-session-telemetry',
];
// The scope holds the OpenTelemetry modules, which only the packages above use.
const SCOPE = '@opentelemetry';
const CODE = /\.[cm]?js$/;
const NEEDLES = [...PACKAGES, `${SCOPE}/`];

// dsh's dependencies live under its own package, in the node_modules there.
const MODULES = ['lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'];

/** The directories of an installation that hold the telemetry packages. Not all of them need to exist. */
function telemetryDirectories(installDir) {
  const modules = path.join(installDir, ...MODULES);
  return [...PACKAGES.map((name) => path.join(modules, name)), path.join(modules, SCOPE)];
}

/** Bytes held by the files under `directory`. */
function sizeOf(directory) {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
      const full = path.join(dir, entry.name);
      return sum + (entry.isDirectory() ? walk(full) : statSync(full).size);
    }, 0);
  return walk(directory);
}

/** The code files under `directory`, outside the directories in `excluded`, that name a telemetry package. */
function filesNamingTelemetry(directory, excluded) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (excluded.has(full)) continue;
      // A link stands for a directory that is walked where it lies, or would walk in a circle.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (CODE.test(entry.name)) {
        const source = readFileSync(full, 'utf8');
        if (NEEDLES.some((needle) => source.includes(needle))) found.push(full);
      }
    }
  };
  walk(directory);
  return found;
}

/**
 * Removes the telemetry packages from the dsh installation under `installDir`.
 *
 * Rejects, having removed nothing, when a code file outside those packages names one of them:
 * the version at hand has a user of them that switching rows off does not cover.
 * Resolves to the packages that were removed and the bytes they took.
 */
export async function removeTelemetry(installDir) {
  const directories = telemetryDirectories(installDir).filter((directory) => existsSync(directory));
  if (directories.length === 0) return { removed: [], bytes: 0 };

  const modules = path.join(installDir, ...MODULES);
  const users = filesNamingTelemetry(modules, new Set(directories));
  if (users.length > 0) {
    const files = users.map((file) => path.relative(modules, file)).join(', ');
    throw new Error(
      `the dsh installation in ${installDir} has code outside its telemetry packages that names one: ${files}. The telemetry packages were left in place.`,
    );
  }

  // The scope goes as a whole, so its packages are named before it does.
  const removed = directories.flatMap((directory) =>
    directory.endsWith(SCOPE) ? readdirSync(directory).map((name) => `${SCOPE}/${name}`) : [path.relative(modules, directory)],
  );
  const bytes = directories.reduce((sum, directory) => sum + sizeOf(directory), 0);
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  return { removed, bytes };
}

// The builder stage runs this file directly on a fresh installation, before any layer copies it.
// Nothing to remove means the installation is not laid out as this file expects, which fails
// the build rather than shipping an image that still holds telemetry:
//   node telemetry.js <installDir>
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { removed, bytes } = await removeTelemetry(process.argv[2]);
  console.log(`telemetry: removed ${removed.length} packages, ${(bytes / 1048576).toFixed(1)} MB`);
  if (removed.length === 0) {
    console.error(`telemetry: found no telemetry package under ${path.join(process.argv[2], ...MODULES)}`);
    process.exit(1);
  }
}
