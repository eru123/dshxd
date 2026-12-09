#!/bin/sh
# Installs one exact version of DeepSeek Harness into /opt/dsh.
#
# Runs inside the builder stage:
#   scripts/install-dsh.sh <version-spec> <allow-scripts>
#
# <version-spec> is an npm dist-tag, an exact version, or a range. It is resolved here so the
# install always names one exact version, whatever the build asked for.
set -eu

spec="$1"
allow_scripts="$2"
prefix=/opt/dsh

# npm view prints a bare version for a tag or an exact spec, and a list for a range whose last
# entry is the newest matching release.
version="$(npm view "@deepseek-ai/dsh@${spec}" version --json \
  | node -e 'const v = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(Array.isArray(v) ? v.at(-1) : v)')"

# npm does not run a dependency's install scripts unless the package is listed. Strict mode turns
# an unlisted package with install scripts into a build error instead of a silently unbuilt addon.
# It also insists on a prefix whose lib directory already exists.
mkdir -p "$prefix/lib"
npm install -g --prefix "$prefix" --no-audit --no-fund \
  --allow-scripts="$allow_scripts" --strict-allow-scripts \
  "@deepseek-ai/dsh@${version}"

installed="$(node -p "require('${prefix}/lib/node_modules/@deepseek-ai/dsh/package.json').version")"
if [ "$installed" != "$version" ]; then
  echo "install-dsh: expected @deepseek-ai/dsh ${version} but found ${installed}" >&2
  exit 1
fi

echo "$version" > /dsh-version
echo "install-dsh: @deepseek-ai/dsh ${version} installed in ${prefix}"
