# dshxd

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) in a container on
Debian 13, reachable from your LAN.

`dsh web` serves its UI on a loopback address only and refuses to bind anywhere else. dshxd runs
it in a container and puts a small reverse proxy in front of it that answers on every interface,
so the UI opens from another machine. The proxy also signs the browser in: since 0.1.2, dsh wants
a launch token on the first visit, and the proxy presents it.

- Debian 13 (trixie) and Node 24, with the official `@deepseek-ai/dsh` package from npm
- The dsh version is a build input: `latest`, another dist-tag, or an exact version
- Four variants: `slim`, `devtools-min`, `devtools`, `admin`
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

Then open `http://<host>:3080/`. The first build downloads about 1.3 GB of packages and takes a
few minutes. Later builds reuse those layers as long as their inputs are the same. Watch it come
up with `docker compose logs -f`.

To run a published image instead of building:

```bash
docker run -d --name dshxd --init --restart unless-stopped \
  -p 3080:3080 \
  -v dsh-data:/root/.dsh \
  -v dsh-workspace:/workspace \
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

## Variants

| `VARIANT`      | Contents                                                                                       |
|----------------|------------------------------------------------------------------------------------------------|
| `slim`         | dsh and the proxy. The default, and the smallest image.                                        |
| `devtools-min` | `slim` plus git, curl, wget, nano, jq, procps, unzip, pnpm, uv                                  |
| `devtools`     | `devtools-min` plus vim, openssh-client, zip, htop, tmux, tree, openssl, python3, build-essential, bash-completion |
| `admin`        | `devtools` plus the admin console, which installs and switches dsh versions while the container runs |

pnpm is what `dsh` manages plugins with, and uv runs the `uvx`-launched MCP servers that many
plugins use.

```bash
docker build --build-arg VARIANT=devtools -t dshxd:devtools .
```

### The admin variant

The `admin` variant serves a console at `/__admin/` that lists the releases on npm, installs the
one you pick, restarts dsh, and changes the npm registry. Installing stops dsh first, streams
npm's output to the page, and starts dsh again. If the install fails, the page shows npm's reason
and the previous version goes back up.

It installs into `/opt/dsh`, so give that directory a volume:

```bash
docker run -d --name dshxd --init --restart unless-stopped \
  -p 3080:3080 \
  -v dsh-data:/root/.dsh \
  -v dsh-install:/opt/dsh \
  -e PROXY_USERNAME=yourname -e PROXY_PASSWORD=yourpassword \
  dshxd:admin
```

With docker compose, add the second file:

```bash
VARIANT=admin docker compose -f docker-compose.yml -f docker-compose.admin.yml up -d --build
```

A fresh volume is filled from the image, so the version the image was built with is installed
from the start. Later, a newer image does not replace what the volume holds. The console shows
both versions and offers to install the bundled one.

## Configuration

Settings come from the environment. Compose reads them from `.env`.

| Variable               | Default   | Meaning                                                                                     |
|------------------------|-----------|---------------------------------------------------------------------------------------------|
| `PROXY_USERNAME`       | unset     | Basic Auth username. Auth is on only when this and `PROXY_PASSWORD` are both set.            |
| `PROXY_PASSWORD`       | unset     | Basic Auth password.                                                                        |
| `DSH_PORT`             | `3079`    | Where dsh listens, inside the container on `127.0.0.1`.                                      |
| `PROXY_PORT`           | `3080`    | Where the proxy listens, on every interface. This is the port to publish.                    |
| `DSH_WORKDIR`          | `/workspace` | dsh treats the directory it starts in as the agent's workspace root. Mount a project here. |
| `DSH_ARGS`             | unset     | Extra arguments for `dsh web`, for example `--trusted-host dsh.lan`.                         |
| `DSH_STARTUP_TIMEOUT`  | `120`     | Seconds dsh gets to start listening before the container gives up.                           |
| `DSH_TOKEN`            | unset     | A launch token given by hand. Without it, the token is read from what dsh prints.           |
| `DSHXD_MODE`           | by variant | `standalone` or `admin`. The admin variant defaults to `admin`, the others to `standalone`.  |

The admin variant also reads:

| Variable              | Default                      | Meaning                                                  |
|-----------------------|------------------------------|----------------------------------------------------------|
| `DSH_INSTALL_DIR`     | `/opt/dsh`                   | Where dsh is installed. Mount a volume here.             |
| `NPM_CONFIG_REGISTRY` | `https://registry.npmjs.org/`| Registry for installing dsh. A registry saved on the admin page takes precedence. |
| `NPM_ALLOW_SCRIPTS`   | the 0.2.x list               | Packages allowed to run install scripts during an install. |

## Build inputs

| Build arg           | Default                                   | Meaning                                       |
|---------------------|-------------------------------------------|-----------------------------------------------|
| `DSH_VERSION`       | `latest`                                  | A dist-tag or an exact version.               |
| `VARIANT`           | `slim`                                    | See the table above.                          |
| `BASE_IMAGE`        | `node:24-trixie-slim`                     | Node image for both build stages. dsh needs Node 24.9 or newer. |
| `NPM_REGISTRY`      | `https://registry.npmjs.org/`             | Registry used to resolve and download dsh.    |
| `NPM_ALLOW_SCRIPTS` | the 0.2.x list                            | Packages allowed to run install scripts.      |
| `PNPM_VERSION`      | `12.28.0`                                 | pnpm release for the tooled variants.         |
| `UV_VERSION`        | `0.13.13`                                 | uv release for the tooled variants.           |
| `VCS_REF`           | unset                                     | Commit the image was built from, kept as a label. |

## Data

| Path          | Holds                                                                     |
|---------------|---------------------------------------------------------------------------|
| `/root/.dsh`  | Settings, profiles, credentials, and sessions. Mount `dsh-data:/root/.dsh`. |
| `/workspace`  | The agent's workspace root.                                               |
| `/opt/dsh`    | The installed dsh. Only the `admin` variant needs a volume here.          |

To erase everything dsh remembers, remove the `dsh-data` volume.

## How it works

1. The supervisor starts `dsh web` on `127.0.0.1:3079` and waits until it answers.
2. It opens the proxy on `0.0.0.0:3080` and carries requests and WebSockets to dsh.
3. The proxy checks Basic Auth first, when it is configured.
4. For a first visit to the page, it performs dsh's launch-token handshake and hands the browser
   its session cookie. The token itself stays in the container.
5. In dsh's JavaScript it replaces one check, so that the settings features work when the page is
   opened from a LAN address and not only from `localhost`.
6. In the page it adds a `crypto.randomUUID` fallback that dsh releases before 0.2 needed when
   loaded over plain HTTP.

`GET /__health` answers `200` with a JSON status once the proxy is up, and Docker's health check
uses it.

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
- The admin console installs software into the container. Do not expose it without Basic Auth.
- The container runs as root, as upstream's does, because the agent and the tooled variants
  install packages.

## Building and testing

```bash
cd app && npm test                 # Nothing to install first.
scripts/smoke-test.sh dshxd:slim   # starts a container and checks dsh works behind the proxy
```

The tests run without dsh: they drive the proxy against a stand-in that answers the way dsh
0.2.2 does, and the admin console against stand-ins for `npm` and `dsh`. The smoke test needs the
real thing. It takes an image, starts it with Basic Auth on, and checks what is listed above:
first visit, page, scripts, WebSocket, refusals, the health status the container engine reports,
and a clean stop. It accepts an optional variant and, in `EXPECT_DSH_VERSION`, a version the image
has to contain.

With podman, build with `podman build --format docker`. In the OCI image format buildah leaves out
`HEALTHCHECK`, and the image gets no health status. The compose files set the same check on the
service, so `docker compose` has it either way.

GitHub Actions runs both on every push and pull request, for all four variants. It publishes to
`ghcr.io/eru123/dshxd` only when asked:

| Trigger                                   | dsh version                 | Tags pushed                                       |
|-------------------------------------------|-----------------------------|---------------------------------------------------|
| Tag `v0.2.2-rc.5`                         | `0.2.2-rc.5`                | `0.2.2-rc.5`, `devtools-0.2.2-rc.5`, and so on    |
| Tag `vlatest`                             | whatever `latest` is        | the version tags and `latest`, `devtools-latest`, ... |
| Dispatch with `publish` ticked            | the `dsh_version` input     | version tags, plus the `latest` tags when asked for `latest` |

Each published variant is built for `linux/amd64` and `linux/arm64`. The smoke test runs on
`linux/amd64` only.

## Repository layout

```
Dockerfile                 both build stages, every variant
scripts/install-dsh.sh     resolves the version, installs exactly that one into /opt/dsh
scripts/smoke-test.sh      end-to-end check against a built image
app/entrypoint.sh          runs the mode matching the variant, or the arguments it was given
app/healthcheck.js         the container's health check: exit 0 once the proxy answers on /__health
app/standalone.js          standalone mode: one process that runs dsh and the proxy
app/admin/                 admin mode: the console (console.js), its entry point, and the page
app/lib/                   the proxy and what it shares with the console
app/test/                  the tests and the stand-ins they use
```

## Differences from upstream

| | Upstream | dshxd |
|---|---|---|
| Base image | `node:24-slim`, which is Debian 12 | `node:24-trixie-slim`, which is Debian 13 |
| dsh version | `@next`, written into the Dockerfile | `DSH_VERSION`: a dist-tag or an exact version, resolved and recorded at build time |
| Install scripts | left to npm, which now skips them | an explicit allowlist, and a build error when a version needs another package |
| Install path | `/usr/local`, or `/opt/dsh` in the admin variant | `/opt/dsh` in every variant |
| Proxy | the `http-proxy` package, with its logic repeated in the admin service | Node's standard library only, written once and shared |
| Supervisor | a shell script that `exec`s the proxy and loses its own exit trap | a Node process that stops dsh and exits when asked to |
| dsh exits | the proxy keeps running and answers `502` | the container exits, so its restart policy brings it back |
| Variants | `DEV_TOOLS`, with `admin` as one of its values and tools listed in `.build-variants` | `VARIANT`: `slim`, `devtools-min`, `devtools`, `admin` |
| `test` variant | adds one of the author's own plugins | not carried over |
| Workspace | the image's `/app`, where the proxy's own code is | `/workspace` |
| Health, tests, CI | none | `/__health`, a test suite, a smoke test, and a workflow |

dsh moved on since upstream was last updated, and a few of its assumptions no longer hold.
`node-pty` ships prebuilt binaries for `linux/amd64` and `linux/arm64` now, so nothing has to be
compiled there. The page no longer calls `crypto.randomUUID`, so the fallback is only there for
releases before 0.2. The loopback check is still in place and still gets replaced. The npm in
current Node images also refuses a `--prefix` directory that does not exist yet, and upstream's
admin variant creates that directory only after installing into it.

## License

DeepSeek Harness is MIT-licensed by DeepSeek. This repository is a private project and grants no
license for its own contents.
