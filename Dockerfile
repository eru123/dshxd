# dshxd: DeepSeek Harness (dsh) on Debian 13, behind a reverse proxy that makes it reachable
# from the LAN.
#
# Build inputs
#   DSH_VERSION        @deepseek-ai/dsh to install: a dist-tag (latest, next, alpha) or an exact
#                      version. It is resolved to one exact version during the build.
#   VARIANT            slim (default) | devtools-min | devtools | admin
#   BASE_IMAGE         Node image both stages use. Debian 13 (trixie) by default.
#   NPM_REGISTRY       registry used to resolve and download dsh at build time
#   NPM_ALLOW_SCRIPTS  dependencies allowed to run their install scripts
#   PNPM_VERSION       pnpm release for the tooled variants ("latest" or x.y.z)
#   UV_VERSION         uv release for the tooled variants ("latest" or x.y.z)
#   VCS_REF            commit the image was built from, recorded as a label
#
# dsh needs Node 24.9 or newer.

ARG BASE_IMAGE=node:24-trixie-slim

# Stage 1: install dsh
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

# Stage 2: runtime
FROM ${BASE_IMAGE}

# Brings the pre-FROM argument into this stage; it is out of scope here otherwise.
ARG BASE_IMAGE
ARG VARIANT=slim
ARG DSH_VERSION=latest
ARG PNPM_VERSION=12.28.0
ARG UV_VERSION=0.13.13
ARG VCS_REF=

# The exact dsh version this image was built with, kept outside /opt/dsh because the admin
# variant mounts a volume there.
COPY --from=dsh /dsh-version /app/dsh-version

COPY --from=dsh /opt/dsh /opt/dsh
ENV PATH=/opt/dsh/bin:${PATH}

WORKDIR /app
COPY app/ /app/
RUN chmod +x /app/entrypoint.sh

# Variant-specific system tools. pnpm manages dsh plugins, uv runs the uvx-launched MCP servers
# many plugins depend on.
RUN set -eu; \
    minimal="git curl wget nano jq procps ca-certificates unzip"; \
    full="${minimal} vim openssh-client zip htop tmux tree openssl python3 build-essential bash-completion"; \
    case "${VARIANT}" in \
      slim) packages="" ;; \
      devtools-min) packages="${minimal}" ;; \
      devtools | admin) packages="${full}" ;; \
      *) echo "unknown VARIANT: ${VARIANT}" >&2; exit 1 ;; \
    esac; \
    if [ -n "${packages}" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends ${packages} \
      && rm -rf /var/lib/apt/lists/*; \
      # pnpm's install scripts only swap its JavaScript entry point for a native binary. Without
      # them every pnpm call goes through Node, which is all dsh's plugin management needs.
      npm install -g --no-audit --no-fund --ignore-scripts "pnpm@${PNPM_VERSION}"; \
      curl -LsSf "https://astral.sh/uv/${UV_VERSION}/install.sh" \
        | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh; \
    fi

# DSHXD_VARIANT selects the default startup mode in entrypoint.sh; DSHXD_MODE overrides it.
ENV DSHXD_VARIANT=${VARIANT} \
    DSH_WORKDIR=/workspace

EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "/app/healthcheck.js"]

ENTRYPOINT ["/app/entrypoint.sh"]

# Last, for two reasons. A changed instruction makes the builder redo whatever follows it. And
# on buildah a rebuilt label keeps the old value of an argument from the cache unless a RUN step
# separates it from the ARG; the RUN steps above are what make a new VCS_REF reach the label.
LABEL org.opencontainers.image.title="dshxd" \
      org.opencontainers.image.description="DeepSeek Harness (dsh) on Debian 13, reachable from the LAN through a built-in reverse proxy" \
      org.opencontainers.image.version="${DSH_VERSION}" \
      org.opencontainers.image.variant="${VARIANT}" \
      org.opencontainers.image.base.name="${BASE_IMAGE}" \
      org.opencontainers.image.source="https://github.com/eru123/dshxd" \
      org.opencontainers.image.revision="${VCS_REF}"
