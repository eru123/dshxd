# dshxd: DeepSeek Harness (dsh) on Debian 13, behind a reverse proxy that makes it reachable
# from the LAN, with a console for installing and switching dsh versions. The image ships without
# dsh's telemetry and with the plugins from github.com/eru123/dsh-plugins built in.
#
# Build inputs
#   DSH_VERSION          @deepseek-ai/dsh to install: a dist-tag (latest, next, alpha) or an exact
#                        version. It is resolved to one exact version during the build.
#   BASE_IMAGE           Node image both stages use. Debian 13 (trixie) by default.
#   NPM_REGISTRY         registry used to resolve and download dsh at build time
#   NPM_ALLOW_SCRIPTS    dependencies allowed to run their install scripts
#   PNPM_VERSION         pnpm release ("latest" or x.y.z)
#   UV_VERSION           uv release ("latest" or x.y.z)
#   PLUGINS_REF          commit of eru123/dsh-plugins the built-in plugins come from. A branch
#                        name works too, but a commit is what makes a rebuild give the same image.
#   MCP_SEARXNG_VERSION  mcp-searxng release ("latest" or x.y.z), the search server one of the
#                        plugins starts
#   VCS_REF              commit the image was built from, recorded as a label
#
# dsh needs Node 24.9 or newer.

ARG BASE_IMAGE=node:24-trixie-slim

# Stage 1: install dsh, and take its telemetry out
FROM ${BASE_IMAGE} AS dsh

ARG DSH_VERSION=latest
ARG NPM_REGISTRY=https://registry.npmjs.org/
# The packages @deepseek-ai/dsh 0.2.x depends on that ship install scripts. node-pty compiles
# itself only where it has no prebuilt binary (it ships linux-x64 and linux-arm64).
ARG NPM_ALLOW_SCRIPTS=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs

ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY} \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY scripts/install-dsh.sh /usr/local/bin/install-dsh.sh

# Toolchain for native addons that have no prebuilt binary for the target platform.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

RUN sh /usr/local/bin/install-dsh.sh "${DSH_VERSION}" "${NPM_ALLOW_SCRIPTS}"

# dsh ships telemetry on OpenTelemetry. Its packages are removed here, in the stage whose files
# are copied into the image, so that they are in no layer of it. The console switches the rows
# that mount them off whenever it starts dsh, and repeats the removal for a version it installs.
# This step refuses, and fails the build, if the dsh being installed has another user of them.
COPY app/lib/telemetry.js /dshxd/
RUN node /dshxd/telemetry.js /opt/dsh

# Stage 2: runtime
FROM ${BASE_IMAGE}

ARG PNPM_VERSION=12.28.0
ARG UV_VERSION=0.13.13

# The exact dsh version this image was built with, kept outside /opt/dsh because a volume usually
# goes there and would hide it.
COPY --from=dsh /dsh-version /app/dsh-version

COPY --from=dsh /opt/dsh /opt/dsh
ENV PATH=/opt/dsh/bin:${PATH}

# Tools for the agent's shell. gh is the GitHub CLI, which the GitHub profiles plugin's runner
# calls. pnpm is what dsh manages plugins with, and uv runs the uvx-launched MCP servers many
# plugins use. Python comes with pip, virtual environments and the headers for compiling an
# extension. The system Python stays closed to pip (PEP 668): packages belong in a virtual
# virtual environment, or in one uv makes. pnpm's install scripts are left out: they only swap its
# JavaScript entry point for a native binary, and going through Node is all dsh's plugin
# management needs. The uv installer is saved before it runs, so that a failed download fails the
# build instead of handing the shell an empty script. npm downloads into a cache that is of no
# use in an image, so it keeps one under /tmp that goes with the step.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      git gh curl wget nano jq procps ca-certificates unzip \
      vim openssh-client zip htop tmux tree openssl \
      python3 python3-dev python3-venv python3-pip \
      build-essential bash-completion ripgrep sqlite3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm --cache /tmp/npm-cache install -g --no-audit --no-fund --ignore-scripts "pnpm@${PNPM_VERSION}" \
    && rm -rf /tmp/npm-cache \
    && curl -LsSf -o /tmp/uv-install.sh "https://astral.sh/uv/${UV_VERSION}/install.sh" \
    && env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh /tmp/uv-install.sh \
    && rm -f /tmp/uv-install.sh

# The plugins the image ships with, at one commit. Each plugin imports dsh's packages the way the
# Host does, through a node_modules link of its own (plugins.js adds the link where it is missing).
# The checkout keeps its .git, so the console can move it to a newer commit later ("Update
# plugins", or dshxd plugins update). Give /opt/dsh-plugins a volume for that to outlive the
# container.
ARG PLUGINS_REF=67478e81ecc9ca0724f6be890877d6ea097d44a8
RUN git init -q /opt/dsh-plugins \
    && git -C /opt/dsh-plugins remote add origin https://github.com/eru123/dsh-plugins \
    && git -C /opt/dsh-plugins fetch -q --depth 1 origin "${PLUGINS_REF}" \
    && git -C /opt/dsh-plugins checkout -q --detach FETCH_HEAD \
    && git -C /opt/dsh-plugins rev-parse HEAD > /app/plugins-commit

# Two paths from upstream's image, kept so that what was written for it works here: its dsh
# installation, which the plugins' patch scripts name, and where it keeps global npm packages,
# from which the searxng plugin starts its search server.
RUN mkdir -p /usr/local/lib/node_modules/@deepseek-ai \
    && ln -sfn /opt/dsh/lib/node_modules/@deepseek-ai/dsh /usr/local/lib/node_modules/@deepseek-ai/dsh

ARG MCP_SEARXNG_VERSION=2.13.0
RUN npm --cache /tmp/npm-cache install -g --prefix /usr/local/node-26 --no-audit --no-fund --ignore-scripts "mcp-searxng@${MCP_SEARXNG_VERSION}" \
    && rm -rf /tmp/npm-cache

# The proxy's own code comes last among the inputs, so that a change to it rebuilds none of the
# steps above.
WORKDIR /app
COPY app/ /app/
RUN chmod +x /app/entrypoint.sh /app/bin/dshxd.js \
    && ln -sfn /app/bin/dshxd.js /usr/local/bin/dshxd

# What the image does to dsh and to a fresh Harness home: the plugins' edits to dsh's client
# bundles, and the plugins linked into the web profile. The console repeats it for every dsh it
# starts. The build stops here if any of it fails, since an image without it is not this image.
# What dsh and pnpm leave behind here describes the build, not the container.
RUN node /app/bake.js \
    && rm -rf /root/.dsh/profiles/web/.plugin-manager /tmp/node-compile-cache /tmp/pnpm-store-operation-locks-*

# DSH_TELEMETRY_DISABLED is dsh's own switch for its session telemetry; the console also passes
# it the overlay that switches every telemetry row off. UV_LINK_MODE: the workspace is usually a
# volume, so uv cannot hardlink from its cache and would warn at every install.
ENV DSH_WORKDIR=/workspace \
    DSH_TELEMETRY_DISABLED=1 \
    UV_LINK_MODE=copy

EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "/app/healthcheck.js"]

ENTRYPOINT ["/app/entrypoint.sh"]

# Last, for two reasons. A changed instruction makes the builder redo whatever follows it. And
# on buildah a rebuilt label keeps the old value of an argument from the cache unless a RUN step
# separates it from the ARG; the RUN steps above are what make a new VCS_REF reach the label.
ARG BASE_IMAGE
ARG DSH_VERSION=latest
ARG VCS_REF=
LABEL org.opencontainers.image.title="dshxd" \
      org.opencontainers.image.description="DeepSeek Harness (dsh) on Debian 13 with its telemetry removed and the plugins from eru123/dsh-plugins built in, reachable from the LAN through a built-in reverse proxy, with a console to install and switch dsh versions" \
      org.opencontainers.image.version="${DSH_VERSION}" \
      org.opencontainers.image.base.name="${BASE_IMAGE}" \
      org.opencontainers.image.source="https://github.com/eru123/dshxd" \
      org.opencontainers.image.revision="${VCS_REF}"
