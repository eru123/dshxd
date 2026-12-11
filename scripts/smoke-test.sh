#!/bin/sh
# Starts a container from an image and checks, end to end, that the console has dsh running
# behind the proxy: the page loads, a first visit is signed in, the loopback check is unlocked,
# and a WebSocket opens. It also checks what the image did to dsh: telemetry is out, the plugins
# are in the profile, and the page carries the brand.
#
#   scripts/smoke-test.sh <image>
#
# EXPECT_DSH_VERSION, when set, must match the dsh version in the image.
#
# Needs a container engine (docker, or podman) and curl. The one check that needs a WebSocket
# client runs node inside the container under test, so nothing has to be installed on the host.
set -eu

IMAGE="$1"
PORT="${SMOKE_PORT:-13080}"
USER="smoke"
PASS="s3cret-$(id -u)"
NAME="dshxd-smoke-$$"
BASE="http://127.0.0.1:${PORT}"
WORK="$(mktemp -d)"
trap '$ENGINE rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

ENGINE="${CONTAINER_ENGINE:-$(command -v docker || command -v podman || true)}"
[ -n "$ENGINE" ] || { echo "smoke-test: no docker or podman found" >&2; exit 2; }

fail() {
  echo "  FAIL $*" >&2
  exit 1
}
pass() {
  echo "  ok   $*"
}
# The HTTP status of one request: status <path> [extra curl options]
status() {
  path="$1"
  shift
  curl -s -o /dev/null -m 30 -w '%{http_code}' "$@" "$BASE$path"
}
# A WebSocket opening handshake against the proxy, run from inside the container.
websocket() {
  "$ENGINE" exec -i "$NAME" node --input-type=module - "$1" "$2" "$3" < "$WORK/ws.mjs"
}
# A command line in the container, with its arguments one per line.
commandLines() {
  "$ENGINE" exec "$NAME" sh -c 'for f in /proc/[0-9]*/cmdline; do tr "\000" "\n" < "$f"; done'
}

cat > "$WORK/ws.mjs" <<'EOF'
import http from 'node:http';
// argv[0] is node and argv[1] is "-", because the script arrives on stdin.
const [authorization, cookie, expected] = process.argv.slice(2);
const headers = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};
if (authorization) headers.authorization = authorization;
if (cookie) headers.cookie = cookie;
const request = http.request({
  host: '127.0.0.1',
  port: Number(process.env.PROXY_PORT || 3080),
  path: '/api/remote.mux',
  headers,
});
const finish = (status) => process.exit(String(status) === expected ? 0 : 1);
request.on('upgrade', (response, socket) => {
  socket.destroy();
  finish(response.statusCode);
});
request.on('response', (response) => {
  response.resume();
  response.on('end', () => finish(response.statusCode));
});
request.on('error', () => finish('error'));
request.end();
EOF

echo "smoke-test: $IMAGE"

# What the image says about itself
STAMPED="$("$ENGINE" run --rm --entrypoint cat "$IMAGE" /app/dsh-version)"
REPORTED="$("$ENGINE" run --rm "$IMAGE" dsh --version)"
[ "$STAMPED" = "$REPORTED" ] || fail "dsh reports $REPORTED but the image was stamped $STAMPED"
if [ -n "${EXPECT_DSH_VERSION:-}" ] && [ "$EXPECT_DSH_VERSION" != "$REPORTED" ]; then
  fail "dsh is $REPORTED, expected $EXPECT_DSH_VERSION"
fi
pass "dsh $REPORTED, matching the image stamp${EXPECT_DSH_VERSION:+ and the expected version}"

TOOLS="git gh ssh ssh-keygen tmux python3 pip3 rg sqlite3 pnpm uv"
for tool in $TOOLS; do
  "$ENGINE" run --rm --entrypoint sh "$IMAGE" -c "command -v $tool" >/dev/null 2>&1 || fail "$TOOLS: $tool is missing"
done
pass "tools present: $TOOLS"

# The GitHub profiles plugin runs ssh by this exact path.
"$ENGINE" run --rm --entrypoint sh "$IMAGE" -c "test -x /usr/bin/ssh" || fail "/usr/bin/ssh is missing, which the GitHub profiles plugin names"
pass "ssh is where the GitHub profiles plugin expects it"

# Python as work needs it: a virtual environment with pip in it, and the headers for compiling
# an extension.
cat > "$WORK/python.sh" <<'EOF'
set -e
python3 -m venv /tmp/probe
/tmp/probe/bin/pip --version
python3 - <<'PY'
import os
import sysconfig

path = os.path.join(sysconfig.get_paths()["include"], "Python.h")
raise SystemExit(0 if os.path.exists(path) else "missing " + path)
PY
EOF
"$ENGINE" run --rm -i --entrypoint sh "$IMAGE" < "$WORK/python.sh" >/dev/null 2>&1 || fail "Python lacks a working venv, pip or its headers"
pass "python3 can make a venv with pip, and has its headers"

# What the image did to dsh
PLUGINS_COMMIT="$("$ENGINE" run --rm --entrypoint cat "$IMAGE" /app/plugins-commit)"
case "$PLUGINS_COMMIT" in
  *[!0-9a-f]*|'') fail "/app/plugins-commit does not hold a commit: $PLUGINS_COMMIT" ;;
esac
pass "plugins from eru123/dsh-plugins ${PLUGINS_COMMIT}"

left="$("$ENGINE" run --rm "$IMAGE" sh -c '
  M=/opt/dsh/lib/node_modules/@deepseek-ai/dsh/node_modules
  for p in @opentelemetry @deepseek-ai/dsh-otel @deepseek-ai/dsh-host-product-telemetry-otel @deepseek-ai/dsh-session-telemetry-otel @deepseek-ai/dsh-session-telemetry; do
    [ -e "$M/$p" ] && echo "still in the image: $p"
    true
  done' 2>&1)" || fail "the telemetry check did not run: $left"
[ -z "$left" ] || fail "$left"
pass "no telemetry package in the image"

# The overlay the console starts dsh with, shown over the profile the image ships.
"$ENGINE" run --rm "$IMAGE" dsh --profile web --patch /app/lib/no-telemetry.yml --dump-config > "$WORK/dump.yml" 2> "$WORK/dump.err"
[ ! -s "$WORK/dump.err" ] || fail "dsh complained about the profile: $(head -3 "$WORK/dump.err")"
for row in otel session-telemetry-otel desktop-product-telemetry product-analytics; do
  awk -v id="$row" '
    /^- id: / { found = found || ($0 == "- id: " id); onrow = ($0 == "- id: " id) }
    onrow && $0 == "  disabled: true" { on = 1 }
    END { exit !(found && on) }' "$WORK/dump.yml" || fail "the overlay leaves the $row row on"
done
pass "the overlay switches the four telemetry rows off"

# The built-in bundle that takes the official DeepSeek provider out, as the profile holds it.
for row in llm-deepseek llm-deepseek-account; do
  awk -v id="$row" '
    /^- id: / { found = found || ($0 == "- id: " id); onrow = ($0 == "- id: " id) }
    onrow && $0 == "  disabled: true" { on = 1 }
    END { exit !(found && on) }' "$WORK/dump.yml" || fail "the $row row is on, so the official DeepSeek provider is back"
done
awk '
  /^- id: / { onrow = ($0 == "- id: ui-settings-models") }
  onrow && $0 == "    credentialOnboarding: false" { off = 1 }
  END { exit !off }' "$WORK/dump.yml" || fail "the first-run prompt for a DeepSeek API key can still open"
pass "the official DeepSeek provider is off, and its first-run prompt with it"

# Start with Basic Auth on
"$ENGINE" run -d --name "$NAME" --init -p "127.0.0.1:${PORT}:3080" \
  -e "PROXY_USERNAME=$USER" -e "PROXY_PASSWORD=$PASS" "$IMAGE" >/dev/null

n=0
until [ "$(status /__health)" = "200" ]; do
  n=$((n + 1))
  [ "$n" -lt 240 ] || fail "the proxy did not become healthy; last status $(status /__health)"
  sleep 1
done
pass "healthy after ${n}s"

credentials="-u $USER:$PASS"

# The console is up first; dsh follows a few seconds later.
n=0
until curl -s -m 30 $credentials "$BASE/__admin/api/state" | grep -q '"status":"ready"'; do
  n=$((n + 1))
  [ "$n" -lt 240 ] || fail "dsh did not come up behind the console; $(curl -s -m 30 $credentials "$BASE/__admin/api/state")"
  sleep 1
done
pass "dsh is running behind the console"

# dsh was started with the overlay and with dsh's own telemetry switch
commandLines > "$WORK/cmdline.txt"
grep -qx "/app/lib/no-telemetry.yml" "$WORK/cmdline.txt" || fail "the running dsh was not started with the telemetry overlay"
pass "the running dsh carries the telemetry overlay"

# The profile dsh booted: the plugins the image ships with, linked to the image's checkout
cat > "$WORK/profile.mjs" <<'EOF'
import { readFileSync, realpathSync } from 'node:fs';
const profile = '/root/.dsh/profiles/web';
const dshModules = '/opt/dsh/lib/node_modules/@deepseek-ai/dsh/node_modules';
const manifest = JSON.parse(readFileSync(`${profile}/package.json`, 'utf8'));
const plugins = manifest.dsh.profile.bundles.filter((name) => name.startsWith('@local/'));
const problems = [];
// The checkout's dshxd.json lists them.
const expected = JSON.parse(readFileSync('/opt/dsh-plugins/dshxd.json', 'utf8')).plugins.length;
if (plugins.length !== expected) problems.push(`${plugins.length} plugins in the profile, expected ${expected}`);
for (const name of plugins) {
  try {
    const directory = realpathSync(`${profile}/node_modules/${name}`);
    if (!directory.startsWith('/opt/dsh-plugins/plugins/')) problems.push(`${name} links to ${directory}`);
    if (realpathSync(`${directory}/node_modules`) !== dshModules) problems.push(`${name} does not link to dsh's packages`);
  } catch (error) {
    problems.push(`${name}: ${error.message}`);
  }
}
// The path upstream's image keeps dsh under, which the plugins' patch scripts name.
if (realpathSync('/usr/local/lib/node_modules/@deepseek-ai/dsh') !== '/opt/dsh/lib/node_modules/@deepseek-ai/dsh') {
  problems.push("upstream's dsh path is not an alias of this image's");
}
if (problems.length > 0) console.log(problems.join('\n'));
process.exit(problems.length === 0 ? 0 : 1);
EOF
profile="$("$ENGINE" exec -i "$NAME" node --input-type=module - < "$WORK/profile.mjs" 2>&1)" || fail "the profile: $(printf '%s' "$profile" | tr '\n' ';')"
pass "the profile holds every built-in plugin, linked into the image"

[ "$(status /)" = "401" ] || fail "a request without credentials was not refused"
curl -s -m 30 -o /dev/null -D - "$BASE/" | grep -qi '^www-authenticate: *basic realm=' || fail "no Basic Auth challenge"
pass "requests without credentials are refused with a challenge"
[ "$(status / -u "$USER:wrong-password")" = "401" ] || fail "a wrong password was accepted"
pass "a wrong password is refused"
[ "$(status /manifest.webmanifest)" != "401" ] || fail "a public path demanded credentials"
pass "public paths are served without credentials"

# First visit, session, page
: > "$WORK/jar"
first="$(curl -s -o /dev/null -m 60 -w '%{http_code}' $credentials -c "$WORK/jar" "$BASE/")"
[ "$first" = "303" ] || fail "a first visit got $first instead of the 303 that signs the browser in"
COOKIE="$(awk '$6 ~ /^dsh-auth-/ { print $6 "=" $7 }' "$WORK/jar" | tail -n 1)"
[ -n "$COOKIE" ] || fail "the first visit set no session cookie"
pass "a first visit is signed in (303 and a session cookie)"

curl -s -m 60 $credentials -b "$WORK/jar" --compressed -o "$WORK/page.html" "$BASE/"
grep -q '<head' "$WORK/page.html" || fail "the page was not served"
grep -q 'crypto.randomUUID=function' "$WORK/page.html" || fail "the page reached the browser unrewritten"
grep -q 'DeepSeek Harness' "$WORK/page.html" && fail "the page still names the upstream product"
grep -q 'SKIDDPH Harness' "$WORK/page.html" || fail "the page does not carry the brand"
curl -s -m 30 $credentials -b "$WORK/jar" "$BASE/manifest.webmanifest" | grep -q '"name": "SKIDDPH Harness"' || fail "the manifest does not carry the brand"
pass "the page is served, rewritten and branded"

# The loopback check in dsh's scripts
NEEDLE='isLoopbackHostname(pageLocation.hostname)'
resources="$(grep -o 'plugins/??[^"]*\|assets/[A-Za-z0-9._-]*\.js' "$WORK/page.html" | sed 's/&amp;/\&/g')"
[ -n "$resources" ] || fail "the page references no scripts"
count=0
unlocked=0
branded=0
while IFS= read -r resource; do
  curl -s -m 120 $credentials -b "$WORK/jar" --compressed -o "$WORK/bundle.js" "$BASE/$resource"
  count=$((count + 1))
  grep -qF "$NEEDLE" "$WORK/bundle.js" && fail "$resource still carries the loopback check"
  grep -q 'pageLocation===void 0||true' "$WORK/bundle.js" && unlocked=$((unlocked + 1))
  # The wording patch replaced the product name wherever the client bundles show it.
  grep -q 'DeepSeek Harness' "$WORK/bundle.js" && fail "$resource still names the upstream product"
  grep -q 'SKIDDPH Harness' "$WORK/bundle.js" && branded=$((branded + 1))
done <<EOF
$resources
EOF
pass "$count scripts fetched, none still carries the loopback check ($unlocked unlocked) or the upstream name ($branded branded)"

# Websocket
AUTH="Basic $(printf '%s:%s' "$USER" "$PASS" | base64 | tr -d '\n')"
websocket "$AUTH" "$COOKIE" 101 || fail "the WebSocket did not open for a signed-in browser"
pass "a WebSocket opens for a signed-in browser"
websocket "$AUTH" "" 401 || fail "a WebSocket opened without a session"
pass "a WebSocket without a session is refused"
websocket "" "$COOKIE" 401 || fail "a WebSocket opened without proxy credentials"
pass "a WebSocket without proxy credentials is refused"

# The console
curl -s -m 30 $credentials "$BASE/__admin/api/state" > "$WORK/state.json"
grep -q "\"installed\":\"$REPORTED\"" "$WORK/state.json" || fail "the console does not report dsh $REPORTED as installed"
grep -q '"status":"ready"' "$WORK/state.json" || fail "the console reports dsh as $(sed -n 's/.*"status":"\([^"]*\)".*/\1/p' "$WORK/state.json")"
grep -q '"problems":\[\]' "$WORK/state.json" || fail "the console reports a problem: $(grep -o '"problems":\[[^]]*\]' "$WORK/state.json")"
EXPECTED_PLUGINS="$("$ENGINE" exec "$NAME" node -p "require('/opt/dsh-plugins/dshxd.json').plugins.length")"
grep -q "\"customization\":{\"commit\":\"$PLUGINS_COMMIT\",\"plugins\":$EXPECTED_PLUGINS," "$WORK/state.json" || fail "the console does not report the $EXPECTED_PLUGINS built-in plugins"
curl -s -m 30 $credentials "$BASE/__admin/" | grep -q '<html' || fail "the console page was not served"
pass "the console reports dsh $REPORTED installed and ready with $EXPECTED_PLUGINS built-in plugins, nothing left undone, and serves its page"

# Restarts from inside: the dshxd command reaches the control socket, and dsh-reload watches it.
watchers=""
for _ in $(seq 1 30); do
  watchers="$("$ENGINE" exec "$NAME" dshxd status --json | node -e "let t='';process.stdin.on('data',c=>t+=c).on('end',()=>console.log(JSON.parse(t).restart.watchers))" 2>/dev/null || true)"
  [ "${watchers:-0}" -ge 1 ] 2>/dev/null && break
  sleep 1
done
[ "${watchers:-0}" -ge 1 ] 2>/dev/null || fail "dsh-reload is not watching the control socket (dshxd status reports ${watchers:-no answer})"
"$ENGINE" exec "$NAME" dshxd status | grep -q "^dsh .*: ready$" || fail "dshxd status does not report dsh as ready"
pass "the dshxd command answers, and dsh-reload watches for restart requests"

# The browser bridge: /__browser/ answers without the Basic Auth login, from the dsh-browser
# plugin inside dsh, and refuses a browser that is not paired.
hello=""
for _ in $(seq 1 30); do
  hello="$(curl -s -m 30 "$BASE/__browser/hello" || true)"
  echo "$hello" | grep -q '"ok":true' && break
  sleep 1
done
echo "$hello" | grep -q '"product":"SKIDDPH Harness"' || fail "the browser bridge does not answer at /__browser/hello (got: ${hello:-nothing})"
[ "$(status /__browser/poll)" = 401 ] || fail "the browser bridge lets an unpaired browser poll"
[ "$(status /__browserx)" = 401 ] || fail "a path next to /__browser/ skips Basic Auth"
pass "the browser bridge answers without the login, and only to paired browsers"

# The image's own health check, as the container engine reports it. Docker runs the first probe
# 30 seconds after the start, so by now it has usually answered.
if [ -z "$("$ENGINE" image inspect -f '{{ if .Config.Healthcheck }}yes{{ end }}' "$IMAGE")" ]; then
  fail "the image has no health check (on podman, build it with --format docker)"
fi
healthOf() {
  "$ENGINE" inspect -f '{{ .State.Health.Status }}' "$NAME" 2>/dev/null
}
n=0
until [ "$(healthOf)" = "healthy" ]; do
  n=$((n + 1))
  [ "$n" -lt 45 ] || fail "the container engine reports the container as $(healthOf), not healthy"
  sleep 2
done
pass "reported healthy by the container engine"

# Logs and shutdown
if "$ENGINE" logs "$NAME" 2>&1 | grep -q ' ERROR \|did not activate'; then
  "$ENGINE" logs "$NAME" 2>&1 | grep ' ERROR \|did not activate' >&2
  fail "the container logged an error, or a profile entry did not activate"
fi
pass "no errors in the container log, and every profile entry activated"

"$ENGINE" stop -t 30 "$NAME" >/dev/null
[ "$("$ENGINE" inspect -f '{{ .State.ExitCode }}' "$NAME")" = "0" ] || fail "the container did not stop cleanly"
pass "stops cleanly"

echo "smoke-test: $IMAGE passed"
