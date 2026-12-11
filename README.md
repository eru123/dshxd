# dshxd

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) in a container on
Debian 13, reachable from your LAN.

`dsh web` serves its UI on a loopback address only and refuses to bind anywhere else. dshxd runs
it in a container and puts a small reverse proxy in front of it that answers on every interface,
so the UI opens from another machine. The proxy also signs the browser in: since 0.1.2, dsh wants
a launch token on the first visit, and the proxy presents it.

- Debian 13 (trixie) and Node 24, with the official `@deepseek-ai/dsh` package from npm
- The dsh version is a build input: `latest`, another dist-tag, or an exact version
- dsh's telemetry is switched off, and the packages behind it are not in the image
- The plugins from [eru123/dsh-plugins](https://github.com/eru123/dsh-plugins) are built in, which
  is why the UI calls itself SKIDDPH Harness
- A console at `/__admin/` that installs and switches dsh versions while the container runs
- Nothing to install for the proxy itself: it is written against Node's standard library

A re-creation, in English only, of [smanx/deepseek-harness-docker](https://github.com/smanx/deepseek-harness-docker).
The [differences](#differences-from-upstream) are listed at the end.

## Quick start

```bash
git clone git@github.com:eru123/dshxd.git
cd dshxd
cp .env.example .env       # set PROXY_USERNAME and PROXY_PASSWORD before the next step
docker compose up -d --build
```

Then open `http://<host>:3080/`, or `http://<host>:3080/__admin/` for the console. The first build
downloads about 1.3 GB of packages and takes a few minutes. Later builds reuse those layers as
long as their inputs are the same. Watch it come up with `docker compose logs -f`.

To run a published image instead of building:

```bash
docker run -d --name dshxd --init --restart unless-stopped \
  -p 3080:3080 \
  -v dsh-data:/root/.dsh \
  -v dsh-workspace:/workspace \
  -v dsh-install:/opt/dsh \
  -v dsh-plugins:/opt/dsh-plugins \
  -e PROXY_USERNAME=yourname -e PROXY_PASSWORD=yourpassword \
  ghcr.io/eru123/dshxd:latest
```

## Choosing the dsh version

`DSH_VERSION` is the one input that decides which dsh an image contains:

```bash
# Whatever npm's "latest" tag points at on the day of the build. This is the default.
docker build -t dshxd .

# One exact release.
docker build --build-arg DSH_VERSION=0.2.2-rc.5 -t dshxd:0.2.2-rc.5 .

# Another dist-tag.
docker build --build-arg DSH_VERSION=next -t dshxd:next .
```

With docker compose, set it in `.env` and rebuild: `DSH_VERSION=0.2.2-rc.5 docker compose up -d --build`.

Whichever form you pass, the build resolves it to one exact version first and installs exactly
that, so a `latest` build cannot end up half way between two releases. It then checks that the
installed package reports the same version and records it:

```bash
docker run --rm --entrypoint cat dshxd /app/dsh-version
docker run --rm dshxd dsh --version
docker image inspect dshxd --format '{{ index .Config.Labels "org.opencontainers.image.version" }}'
```

The label holds what was asked for: the exact version when you passed one, and the word `latest`
when you passed that. Pass an exact version for images whose version you need to tell apart
without starting them.

### When a version needs a package added to the allowlist

npm runs a dependency's install scripts only for packages on an allowlist. The default list
covers dsh 0.2.x. Another release can depend on a package that is not on it, and the build then
stops and names it rather than silently leaving it uninstalled. For 0.1.7-rc.2 it says:

```
npm error code ESTRICTALLOWSCRIPTS
npm error --strict-allow-scripts: 1 package(s) have install scripts not covered by allowScripts:
npm error   @google/genai@1.52.0 (preinstall: echo 'preinstall: no-op')
```

Add the package and build again:

```bash
docker build --build-arg DSH_VERSION=0.1.7-rc.2 \
  --build-arg NPM_ALLOW_SCRIPTS=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs,@google/genai \
  -t dshxd:0.1.7-rc.2 .
```

Only add a package once you have looked at what its script does.

## Telemetry

The image ships without dsh's telemetry, in two ways that each hold on their own:

- **Switched off.** Whenever the console starts dsh, it passes `app/lib/no-telemetry.yml` with
  `--patch`, after every other layer of the profile, and sets `DSH_TELEMETRY_DISABLED=1`, which is
  dsh's own switch. The overlay switches off four rows: `otel`, `session-telemetry-otel`,
  `desktop-product-telemetry` and `product-analytics`. Nothing in the profile's own patch layer
  can switch them back on, because that layer comes first.
- **Removed.** The build takes the packages behind those rows out of the installation before any
  layer of the image is made from it: three of dsh's packages, the one only they use, and the ten
  OpenTelemetry modules. With dsh 0.2.2-rc.5 that is 14 packages and about 16 MB, and they are in
  no layer of the image.

Before removing anything, the build checks that no code outside those packages loads one of them.
A newer dsh with another user of them stops the build and names the file, rather than starting
with a broken package or shipping with the telemetry still in it.

A version installed later from the console arrives with its telemetry again, so the console
repeats both steps before it starts dsh. Whatever could not be done is listed on the console page
and logged as an error.

One row is left as dsh ships it. `session-log-deepseek` is not telemetry of its own: it adds a
session log to requests made through the official DeepSeek API, and Settings has a switch for it.
To switch it off for the whole image, add this to `app/lib/no-telemetry.yml`:

```yaml
- id: session-log-deepseek
  config:
    enabled: false
```

The overlay comes last, so the switch in Settings would then have no effect.

## Built-in plugins

The image comes with the plugins from [eru123/dsh-plugins](https://github.com/eru123/dsh-plugins)
already in its `web` profile. Between them they turn the UI into SKIDDPH Harness: the mark, the
name, the favicons and the icons of an installed app, and the wording in dsh's client bundles.
The others add a dispatcher, session and skill mentions, sidebar tweaks, a usage report, session
archiving, web search through SearXNG, the SKIDDPH writing style, and the `/apps` path. One takes
the official DeepSeek provider out, and with it the prompt for a DeepSeek API key on the first
visit. The Models page then starts with your own providers. Another gives each session its own
GitHub profile. A Files page lists what sessions uploaded, generated and edited, and dsh-reload
restarts dsh by itself when plugins change.

How it is put together:

- The build checks the repository out at one commit (`PLUGINS_REF`) into `/opt/dsh-plugins`, and
  records the commit in `/app/plugins-commit`. The checkout keeps its git history file, so it can
  move to a newer commit later (see [Loading plugin changes](#loading-plugin-changes)).
- The checkout's `dshxd.json` lists the plugins to link, in bundle order, and the patch scripts to
  run. A checkout without that file gets the list in `app/lib/plugins.js`.
- Each plugin directory gets a `node_modules` link to dsh's packages, which is how the plugins
  import them.
- The six patch scripts the repository ships with are run against dsh's client bundles. They edit
  dsh's own files, keep a copy of each with `.orig` appended, and are safe to repeat.
- The plugins are linked into the profile with dsh's own command, `dsh plugin --profile web add`,
  so the profile ends up the way the Plugins page leaves it: a `link:` dependency and a place in
  the bundle list for each.
- `/usr/local/lib/node_modules/@deepseek-ai/dsh` is a link to the installation in `/opt/dsh`. It is
  the path upstream's image keeps dsh under, which the patch scripts name and which a profile
  carried over from that image links to.

A fresh `/root/.dsh` volume holds the profile from the start. With any other `/root/.dsh`, the
console adds the plugins the profile lacks before it starts dsh, and it repeats the patches after
a version installed from the console. A plugin the profile already holds is left alone: it can be
switched off on the Plugins page, and it stays off. Removing one does not stick, since the next
start adds it again.

`@local/mcp-searxng` starts the `mcp-searxng` search server from `/usr/local/node-26/bin`, where
upstream's image keeps global npm packages. The build installs that package there
(`MCP_SEARXNG_VERSION`). The SearXNG instance it asks is the one the plugin names.

`@local/dsh-github-connector` gives each session its own GitHub profile, picked from a chip beside
the message box. It keeps its credentials under `~/.dsh/github-connector`, and the host has to
reach `github.com` and `api.github.com`. Its runner calls `gh`. The plugin declares dsh
`>=0.2.2-rc.5 <0.3.0` in its `engines` field, so dsh 0.3 refuses it until that range is widened.

To take a newer commit of the plugins, change `PLUGINS_REF` and rebuild. A new dsh version can
change the bundles the patch scripts edit. A patch that no longer finds its text fails, which
fails the build. After an install from the console it is shown there instead, and dsh still starts.

## Loading plugin changes

dsh loads plugins when it starts, so a changed or new plugin needs a restart. dshxd does that by
itself, without anyone opening the console:

- **The control socket.** The console listens on `/run/dshxd/control.sock` (`DSHXD_SOCKET`), which
  only root inside the container can open. dsh gets its path in `DSHXD_SOCKET`, and so does the
  agent's shell.
- **The `dshxd` command.** In the container's shell, an agent's included:

  ```sh
  dshxd restart --reason "load the new plugin"   # once every session is idle
  dshxd restart --now                            # right away, ending any turn in progress
  dshxd restart cancel
  dshxd plugins update [--ref BRANCH]            # newest commit of the branch, then restart
  dshxd status
  ```

- **Waiting for idle sessions.** A restart "when idle" waits for the `dsh-reload` plugin, which
  can see whether any session is running. It keeps a watch open on the socket, waits until every
  session has been idle for two seconds, and then asks for the restart. An agent that asks for a
  restart is running itself, so the restart comes after its reply. Without `dsh-reload`, only a
  restart "now" is possible.
- **Pages reload by themselves.** `dsh-reload` shows a bar while a restart waits, with Restart now
  and Cancel, and reloads open pages once dsh is back. A page loaded during the restart gets a
  short "Restarting" page that reloads by itself, instead of the console.
- **Updating the plugins.** The console's Plugins card, or `dshxd plugins update`, fetches the
  newest commit of a branch (`main` unless one was saved) into `/opt/dsh-plugins`. A checkout with
  changes of its own is left alone unless the update is forced. Give `/opt/dsh-plugins` a volume
  (`dsh-plugins` in the compose file) so the update outlives the container. As with `/opt/dsh`, a
  newer image does not replace what the volume holds; the console shows both commits.
- **Starting clean.** When the checkout moved to another commit since the last start, the files
  the patch scripts changed go back to their `.orig` copies before the scripts run again. An
  edited script then patches the files it was written for.

## Browser control

The dsh-browser plugin lets agents use tabs in your own Chrome through the SKIDDPH Browser
extension. The extension connects out to the Harness over HTTPS, so a Harness on a server works.

- The proxy forwards `/__browser/` to the plugin's socket (`DSH_BROWSER_SOCKET`) ahead of Basic
  Auth, because an extension cannot send that login. The plugin accepts only browsers paired with
  a code from its Browser page, and keeps a hash of each token, not the token.
- Every other path still needs the login, including any path that only starts like it.
- When the plugin is not running, `/__browser/` answers 503.

Setup, the agent's tools and the safety rules are in the plugin's README in eru123/dsh-plugins.

## Admin console

The image serves a console at `/__admin/`. A strip at the top shows dsh's state and uptime, the
installed version, how many plugins are on and at which commit, and any restart that is waiting.
Below it:

- **Plugins**: the checkout's commit, the branch it follows, and the commit the image was built
  with. The page asks GitHub where that branch is (at most every five minutes) and says when it
  has moved on. Update plugins fetches it. Each plugin is listed, with the ones switched off on
  the Plugins page or missing from the profile marked.
- **dsh version**: npm's dist-tags as rows, with the installed one marked, and a field for any
  other version. Installing stops dsh first, streams npm's output to the page, and starts dsh
  again. If the install fails, the page shows npm's reason and the previous version goes back up.
- **Restart**: "When idle" waits for dsh-reload to see every session idle, "Now" restarts right
  away. "When idle" is offered only while dsh-reload is connected.
- **Activity**: restarts, installs, plugin updates and unexpected exits, newest first. The last
  40 are kept in `/opt/dsh/.dshxd/activity.json`.
- **npm registry**: where dsh is downloaded from.

The page follows the system's light or dark setting, and stacks into one column on a phone.

It installs into `/opt/dsh`, so give that directory a volume, as the `docker run` example above
and the compose file do. A fresh volume is filled from the image, so the version the image was
built with is installed from the start. Later, a newer image does not replace what the volume
holds. The console shows both versions and offers to install the bundled one.

The image also carries tools for the agent's shell: git, gh, curl, wget, nano, jq, procps, unzip,
vim, openssh-client, zip, htop, tmux, tree, openssl, build-essential, bash-completion, ripgrep and
sqlite3. gh is the GitHub CLI, which the GitHub profiles plugin's runner calls. pnpm is what `dsh`
manages plugins with, and uv runs the `uvx`-launched MCP servers that many plugins use.

Python 3 comes with pip, with `python3 -m venv`, and with the headers for compiling an extension.
The system Python is closed to pip, as Debian ships it (PEP 668): install into a virtual
environment, or let uv make one (`uv venv`, `uv pip install`, `uvx`). `UV_LINK_MODE=copy` is set,
because the workspace is usually a volume and uv cannot hardlink from its cache into one.

Not in the image: cloud CLIs, the Docker CLI, Go, Rust, Java, ffmpeg, ImageMagick and Chromium.
dsh needs none of them: it ships its own ripgrep, and a LibreOffice engine on WebAssembly for Office
files. Its sandbox would prefer bubblewrap, which cannot create its namespaces inside a container
like this one, and falls back to Landlock, which works there.

## Configuration

Settings come from the environment. Compose reads them from `.env`.

| Variable               | Default                       | Meaning                                                                     |
|------------------------|-------------------------------|-----------------------------------------------------------------------------|
| `PROXY_USERNAME`       | unset                         | Basic Auth username. Auth is on only when this and `PROXY_PASSWORD` are both set. |
| `PROXY_PASSWORD`       | unset                         | Basic Auth password.                                                        |
| `DSH_PORT`             | `3079`                        | Where dsh listens, inside the container on `127.0.0.1`.                      |
| `PROXY_PORT`           | `3080`                        | Where the proxy listens, on every interface. This is the port to publish.    |
| `DSH_WORKDIR`          | `/workspace`                  | dsh treats the directory it starts in as the agent's workspace root. Mount a project here. |
| `DSH_ARGS`             | unset                         | Extra arguments for `dsh web`, for example `--trusted-host dsh.lan`.         |
| `DSH_STARTUP_TIMEOUT`  | `120`                         | Seconds dsh gets to start listening before the start is given up.            |
| `DSH_TOKEN`            | unset                         | A launch token given by hand. Without it, the token is read from what dsh prints. |
| `DSH_INSTALL_DIR`      | `/opt/dsh`                    | Where dsh is installed. Mount a volume here.                                 |
| `DSH_HOME`             | `/root/.dsh`                  | Where dsh keeps its profile and sessions. The built-in plugins go into its `web` profile. |
| `DSH_PLUGINS_DIR`      | `/opt/dsh-plugins`            | The plugins the image ships with.                                             |
| `DSH_PLUGINS_REF`      | `main`                        | The branch "Update plugins" follows, until the console saves another.         |
| `DSHXD_SOCKET`         | `/run/dshxd/control.sock`     | The control socket. Empty switches it off.                                    |
| `DSH_BROWSER_SOCKET`   | `/run/dshxd/browser.sock`     | Where the dsh-browser plugin listens for the Chrome extension. Empty switches `/__browser/` off. |
| `NPM_CONFIG_REGISTRY`  | `https://registry.npmjs.org/` | Registry for installing dsh. A registry saved on the console takes precedence. |
| `NPM_ALLOW_SCRIPTS`    | the 0.2.x list                | Packages allowed to run install scripts during an install.                   |

## Build inputs

| Build arg             | Default                       | Meaning                                       |
|-----------------------|-------------------------------|-----------------------------------------------|
| `DSH_VERSION`         | `latest`                      | A dist-tag or an exact version.               |
| `BASE_IMAGE`          | `node:24-trixie-slim`         | Node image for both build stages. dsh needs Node 24.9 or newer. |
| `NPM_REGISTRY`        | `https://registry.npmjs.org/` | Registry used to resolve and download dsh.    |
| `NPM_ALLOW_SCRIPTS`   | the 0.2.x list                | Packages allowed to run install scripts.      |
| `PNPM_VERSION`        | `12.28.0`                     | pnpm release.                                 |
| `UV_VERSION`          | `0.13.13`                     | uv release.                                   |
| `PLUGINS_REF`         | commit `e0e49df` of `eru123/dsh-plugins` | The built-in plugins. A commit is what makes a rebuild give the same image. |
| `MCP_SEARXNG_VERSION` | `2.13.0`                      | Release of the search server the searxng plugin starts. |
| `VCS_REF`             | unset                         | Commit the image was built from, kept as a label. |

## Data

| Path          | Holds                                                                     |
|---------------|---------------------------------------------------------------------------|
| `/root/.dsh`  | Settings, profiles, credentials, and sessions. Mount `dsh-data:/root/.dsh`. The profile links the plugins into the image, so it needs no plugins of its own. |
| `/workspace`  | The agent's workspace root.                                               |
| `/opt/dsh`    | The installed dsh. Mount `dsh-install:/opt/dsh`, so that a version installed from the console outlives the container. |
| `/opt/dsh-plugins` | The plugins checkout. Mount `dsh-plugins:/opt/dsh-plugins`, so that "Update plugins" outlives the container. |

To erase everything dsh remembers, remove the `dsh-data` volume.

## How it works

1. Before it starts dsh, the server does to the installation what the image did at build time:
   it removes the telemetry packages, runs the plugins' patch scripts, and adds the built-in
   plugins the profile lacks. Repeating it takes under a second when everything is in place. A
   step that fails is shown on the console and does not stop the rest.
2. The server opens the proxy on `0.0.0.0:3080` and starts `dsh web` on `127.0.0.1:3079`, with the
   telemetry overlay among its arguments.
3. Once dsh answers, the proxy carries requests and WebSockets to it.
4. The proxy checks Basic Auth first, when it is configured.
5. For a first visit to the page, it performs dsh's launch-token handshake and hands the browser
   its session cookie. The token itself stays in the container.
6. In dsh's JavaScript it replaces one check, so that the settings features work when the page is
   opened from a LAN address and not only from `localhost`.
7. In the page it adds a `crypto.randomUUID` fallback that dsh releases before 0.2 needed when
   loaded over plain HTTP.

`GET /__health` answers `200` with a JSON status once the server is up, whatever state dsh is in,
and Docker's health check uses it. Until dsh is ready, a visit to the page is redirected to the
console.

dsh only accepts a request when its `Host` is a loopback address and its `Origin` names the same
authority, so the proxy rewrites both to dsh's own address. Its session cookie is bound to that
address as well.

## Security

- **Without `PROXY_USERNAME` and `PROXY_PASSWORD`, access is open.** The container logs a warning
  about it at startup. Nothing checks which host name a request was sent to, so wherever a machine
  can route to the port, a web page in that machine's browser can reach the container too (DNS
  rebinding).
- This image exists to get around three things dsh does on purpose: binding to loopback only,
  requiring the launch token, and hiding settings from non-loopback hosts. A dsh session can run
  shell commands in the container. Treat the published port as shell access to the container.
- Basic Auth over plain HTTP sends the password unencrypted on your network. Keep the port on a
  network you trust, or put an HTTPS proxy in front of it.
- The container log contains dsh's launch line, token included, because dsh prints it.
- The proxy's password and token are not passed to dsh, so the agent's shell cannot read them.
- The console installs software into the container. Do not expose it without Basic Auth.
- The control socket takes no password. Only root in the container can open it, and anything
  running as root there could stop dsh anyway.
- The container runs as root, as upstream's does, because the agent installs packages.

## Building and testing

```bash
cd app && npm test                 # Nothing to install first.
scripts/smoke-test.sh dshxd        # starts a container and checks dsh works behind the proxy
```

The tests run without dsh: they drive the proxy against a stand-in that answers the way dsh
0.2.2 does, and the console against stand-ins for `npm` and `dsh`. The smoke test needs the
real thing. It takes an image, starts it with Basic Auth on, and checks what is listed above:
first visit, page, scripts, WebSocket, refusals, what the console reports, the health status the
container engine reports, and a clean stop. It also checks what the image did to dsh: no telemetry
package is left, the overlay switches the four rows off, the official DeepSeek provider is off, the
profile holds the twelve plugins, the running dsh carries the overlay, and the page and its scripts
carry the brand. In `EXPECT_DSH_VERSION` it takes a version the image has to contain.

With podman, build with `podman build --format docker`. In the OCI image format buildah leaves out
`HEALTHCHECK`, and the image gets no health status. The compose file sets the same check on the
service, so `docker compose` has it either way.

GitHub Actions runs the tests, the build and the smoke test on every push and pull request. It
publishes nothing. Releasing is a separate run, started by hand.

## Releasing

A release is one workflow run, started by hand. It resolves the dsh version asked for, numbers a
rebuild of a version released before, builds the image for `linux/amd64` and `linux/arm64`, runs the
smoke test on the amd64 build, pushes the image to `ghcr.io/eru123/dshxd`, and creates the GitHub
release with its tag:

```bash
gh workflow run release.yml -f dsh_version=latest   # or: alpha, next, 0.2.2-rc.5
gh run list --workflow release.yml                  # then: gh run watch <id>
```

| `dsh_version` | Image tags pushed        | Release          |
|---------------|--------------------------|------------------|
| `latest`      | `0.2.2-rc.5`, `latest`   | `v0.2.2-rc.5`    |
| `alpha`       | `0.2.3-alpha.4`, `alpha` | `v0.2.3-alpha.4` |
| `0.2.2-rc.4`  | `0.2.2-rc.4`             | `v0.2.2-rc.4`    |

A version released before is built again as a numbered rebuild, carrying the dshxd and plugin
changes made since: `v0.2.2-rc.5`, then `v0.2.2-rc.5-r2`, `-r3` and so on. The rebuild's image
gets a tag of its own (`0.2.2-rc.5-r2`), and `0.2.2-rc.5` moves to it. A run for a commit that
was already released for that version stops, since it would publish the same image again.

The table shows what a run would do today. A dist-tag turns into the one version it points at
when the run starts, and the image is built from that version rather than from the dist-tag, so
the release and the image always agree on which dsh they hold. An exact version publishes no
second tag: `latest` moves only when it is asked for by name.

A version with a pre-release suffix, `0.2.2-rc.5`, becomes a pre-release on GitHub. Its image
tags are the same as for any other version: `latest` follows npm even when npm's `latest` is a
release candidate.

The arm64 half is built under emulation, so a run takes a while. Tick `dry_run` on the form, or
pass `-f dry_run=true`, to build both halves and run the smoke test without pushing anything or
creating the release.

A run stops at the build when the plugins' patches do not apply to the dsh version being released,
or when that version has another user of the telemetry packages. Nothing is pushed then: update
the plugins first, or build that version with another `PLUGINS_REF`.

The package is public, so pulling needs no login. That is a setting of the package on GitHub, apart
from the repository's visibility:

```bash
docker pull ghcr.io/eru123/dshxd:latest
```

## Repository layout

```
Dockerfile                 both build stages
scripts/install-dsh.sh     resolves the version, installs exactly that one into /opt/dsh
scripts/smoke-test.sh      end-to-end check against a built image
app/entrypoint.sh          starts the console, or runs the arguments it was given
app/healthcheck.js         the container's health check: exit 0 once the server answers on /__health
app/bake.js                what the image does to dsh and to a fresh Harness home, run by the build
app/admin/                 the console (console.js), the server entry point (server.js), and the page
app/bin/dshxd.js           the dshxd command, linked as /usr/local/bin/dshxd
app/lib/                   the proxy and what it and the console share
app/test/                  the tests and the stand-ins they use
```

## Differences from upstream

| | Upstream | dshxd |
|---|---|---|
| Base image | `node:24-slim`, which is Debian 12 | `node:24-trixie-slim`, which is Debian 13 |
| dsh version | `@next`, written into the Dockerfile | `DSH_VERSION`: a dist-tag or an exact version, resolved and recorded at build time |
| Install scripts | left to npm, which now skips them | an explicit allowlist, and a build error when a version needs another package |
| Install path | `/usr/local`, or `/opt/dsh` in its admin variant | `/opt/dsh` |
| Proxy | the `http-proxy` package, with its logic repeated in the admin service | Node's standard library only, written once and shared |
| Supervisor | a shell script that `exec`s the proxy and loses its own exit trap | a Node process that stops dsh and exits when asked to |
| dsh exits | the proxy keeps running and answers `502` | the console stays up and shows it, and starts dsh again from the page |
| Variants | `DEV_TOOLS`, with `admin` as one of its values and tools listed in `.build-variants` | none: one image with the tools and the console |
| `test` variant | adds one of the author's own plugins | not carried over |
| Plugins | none | the twelve plugins from `eru123/dsh-plugins` built in, at a commit given to the build |
| Telemetry | on, as dsh ships it | switched off, and the packages removed from the image |
| Python | `python3`, for compiling native modules | also pip, `venv` and the headers, plus ripgrep and sqlite3 |
| Workspace | the image's `/app`, where the proxy's own code is | `/workspace` |
| Health, tests, CI | none | `/__health`, a test suite, a smoke test, and a workflow |

dsh moved on since upstream was last updated, and a few of its assumptions no longer hold.
`node-pty` ships prebuilt binaries for `linux/amd64` and `linux/arm64` now, so nothing has to be
compiled there. The page no longer calls `crypto.randomUUID`, so the fallback is only there for
releases before 0.2. The loopback check is still in place and still gets replaced. The npm in
current Node images also refuses a `--prefix` directory that does not exist yet, and upstream's
admin variant creates that directory only after installing into it.

## License

The sources in this repository are under the MIT license, in [LICENSE](LICENSE). DeepSeek Harness
is MIT-licensed by DeepSeek, and so are the plugins from
[eru123/dsh-plugins](https://github.com/eru123/dsh-plugins).
